"""Offline regression tests for the /chat quota and per-turn work budgets."""

from asyncio import Event, run
from contextlib import asynccontextmanager, closing
from datetime import datetime, timezone
from importlib import import_module
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from psycopg import OperationalError


@pytest.fixture
def server_module(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "offline-placeholder")
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "false")
    return import_module("server")


@pytest.fixture
def chat(server_module, monkeypatch):
    app = server_module.server
    classifier = SimpleNamespace(ainvoke=AsyncMock(return_value=AIMessage(content="ALLOW")))
    monkeypatch.setattr(import_module("guard"), "_classifier_llm", classifier)
    monkeypatch.setitem(app.dependency_overrides, server_module.require_registered_user, lambda: {"sub": "user-1"})
    monkeypatch.setattr(app.state, "pool", object(), raising=False)
    monkeypatch.setattr(app.state, "graph", server_module.build_graph(MemorySaver()), raising=False)
    monkeypatch.setattr(server_module, "reserve_daily_quota", AsyncMock(return_value=True))
    monkeypatch.setattr(server_module, "log_security_event", AsyncMock())

    # These request tests supply their own quota store and graph.
    client = TestClient(app)
    yield lambda message, thread_id="default": client.post("/chat", json={"message": message, "thread_id": thread_id})
    client.close()


def test_rejected_classification_also_consumes_quota(chat, server_module, monkeypatch):
    guard = import_module("guard")
    quota = server_module.reserve_daily_quota
    quota.side_effect = [True, False]

    async def classify(_messages):
        quota.assert_awaited_once()
        return AIMessage(content="REJECT")

    classifier = AsyncMock(side_effect=classify)
    monkeypatch.setattr(guard, "_classifier_llm", SimpleNamespace(ainvoke=classifier))

    rejected = chat("Can you tell me a joke?")
    assert rejected.status_code == 200
    assert "I can only help" in rejected.text
    assert chat("Can you tell me a joke?").status_code == 429
    assert quota.await_count == 2
    classifier.assert_awaited_once()
    server_module.log_security_event.assert_awaited_once_with(
        server_module.server.state.pool, user_id="user-1", layer="classifier",
    )


@pytest.mark.parametrize("reply", ["ALLOW for this question", "REJECT: off topic", [], None, RuntimeError("provider down")])
def test_unavailable_classifier_returns_retry_without_starting_the_graph(chat, server_module, monkeypatch, reply):
    classifier = import_module("guard")._classifier_llm.ainvoke
    if isinstance(reply, Exception):
        classifier.side_effect = reply
    else:
        classifier.return_value = SimpleNamespace(content=reply)
    graph = SimpleNamespace(astream_events=AsyncMock())
    monkeypatch.setattr(server_module.server.state, "graph", graph)

    response = chat("What is the rent trend in Glebe?")

    assert response.status_code == 503
    assert "try again" in response.json()["detail"]
    classifier.assert_awaited_once()
    graph.astream_events.assert_not_called()
    server_module.log_security_event.assert_awaited_once_with(
        server_module.server.state.pool, user_id="user-1", layer="classifier_unavailable",
    )


def test_regex_audit_omits_request_data(chat, server_module, monkeypatch):
    decision = import_module("guard").GuardResult(allowed=False, layer="regex")
    monkeypatch.setattr(server_module, "allow_message", AsyncMock(return_value=decision))

    response = chat("My contact details are private.", thread_id="user-1")

    assert response.status_code == 200
    server_module.log_security_event.assert_awaited_once_with(
        server_module.server.state.pool, user_id="user-1", layer="regex",
    )


def test_canary_audit_omits_request_data(chat, server_module, monkeypatch):
    async def stream(*_args, **_kwargs):
        for text in (server_module.CANARY[:5], server_module.CANARY[5:]):
            yield {
                "event": "on_chat_model_stream",
                "metadata": {"langgraph_node": "llm"},
                "data": {"chunk": AIMessage(content=text)},
            }

    monkeypatch.setattr(server_module.server.state, "graph", SimpleNamespace(astream_events=stream))

    response = chat("What is the rent trend in Glebe?", thread_id="user-1")

    assert response.status_code == 200
    assert "[Response withheld.]" in response.text
    assert server_module.CANARY not in response.text
    server_module.log_security_event.assert_awaited_once_with(
        server_module.server.state.pool, user_id="user-1", layer="canary",
    )


@pytest.mark.parametrize("store_error", [OperationalError("quota store offline"), TimeoutError()])
def test_quota_storage_failure_blocks_model_calls(chat, server_module, monkeypatch, store_error):
    server_module.reserve_daily_quota.side_effect = store_error
    guard = AsyncMock()
    monkeypatch.setattr(server_module, "allow_message", guard)

    assert chat("What is the rent trend in Glebe?").status_code == 503
    guard.assert_not_awaited()


@pytest.mark.parametrize("fly_app, allow_memory", [(None, None), ("suburblens-agent", "1")])
def test_missing_quota_storage_refuses_startup(server_module, monkeypatch, fly_app, allow_memory):
    monkeypatch.setattr(server_module, "DB_URI", None)
    for name, value in {"FLY_APP_NAME": fly_app, "AI_ALLOW_IN_MEMORY": allow_memory}.items():
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)

    with pytest.raises(RuntimeError, match="SUPABASE_DB_URL"), TestClient(server_module.server):
        pass


def test_local_memory_mode_is_explicit(server_module, monkeypatch):
    monkeypatch.setattr(server_module, "DB_URI", None)
    monkeypatch.delenv("FLY_APP_NAME", raising=False)
    monkeypatch.setenv("AI_ALLOW_IN_MEMORY", "1")

    with TestClient(server_module.server) as client:
        assert client.get("/health").status_code == 200
        assert server_module.server.state.pool is None
        assert client.get("/chat/quota").status_code in (401, 403)


def test_chat_quota_reads_only_authenticated_account_without_reserving(chat, server_module, monkeypatch):
    quota = {"remaining": 8, "limit": 12, "resetsAt": "2026-12-14T13:00:00+00:00"}
    read = AsyncMock(return_value=quota)
    monkeypatch.setattr(server_module, "read_daily_quota", read)

    with closing(TestClient(server_module.server)) as client:
        response = client.get("/chat/quota?user_id=other-account")

    assert response.status_code == 200
    assert response.json() == quota
    assert response.headers["cache-control"] == "private, no-store"
    read.assert_awaited_once_with(server_module.server.state.pool, "user-1")
    server_module.reserve_daily_quota.assert_not_awaited()


@pytest.mark.parametrize("used,left", [(0, 12), (4, 8), (14, 0)])
def test_chat_quota_uses_configured_limit_and_store_reset_time(server_module, monkeypatch, used, left):
    reset = datetime(2026, 12, 14, 13, tzinfo=timezone.utc)
    cursor = SimpleNamespace(execute=AsyncMock(), fetchone=AsyncMock(return_value=(used, reset)))

    @asynccontextmanager
    async def get_cursor():
        yield cursor

    @asynccontextmanager
    async def get_connection():
        yield SimpleNamespace(cursor=get_cursor)

    monkeypatch.setattr(server_module, "DAILY_LIMIT", 12)
    result = run(server_module.read_daily_quota(SimpleNamespace(connection=get_connection), "user-1"))

    assert result == {"remaining": left, "limit": 12, "resetsAt": reset.isoformat()}
    query, args = cursor.execute.await_args.args
    assert "Australia/Sydney" in query
    assert "u.user_id = %s" in query
    assert args == ("user-1",)


def tool_batch(prefix, count):
    return AIMessage(content="", tool_calls=[
        {"name": "search_suburb", "args": {"name": "Glebe"}, "id": f"{prefix}-{index}"}
        for index in range(count)
    ])


def test_tool_budget_counts_parallel_calls_and_resets_next_turn(chat, monkeypatch):
    graph = import_module("graph")
    data_api = AsyncMock(return_value=[])
    monkeypatch.setattr(import_module("tools"), "_get", data_api)
    monkeypatch.setattr(graph, "MAX_TOOL_CALLS", 2)
    model = AsyncMock(side_effect=[tool_batch("first", 1), tool_batch("over", 2), tool_batch("next", 2)])
    monkeypatch.setattr(graph, "llm", SimpleNamespace(ainvoke=model))
    monkeypatch.setattr(graph, "llm_plain", FakeListChatModel(responses=["Glebe is in Sydney."]))

    limited = chat("Tell me about the suburb of Glebe.")
    assert "too many lookups" in limited.text
    assert data_api.await_count == 1
    assert chat("Tell me about the suburb of Glebe.").text == "Glebe is in Sydney."
    assert data_api.await_count == 3


def test_last_reasoning_call_streams_an_answer_without_tools(chat, monkeypatch):
    graph = import_module("graph")
    data_api = AsyncMock(return_value=[])
    monkeypatch.setattr(import_module("tools"), "_get", data_api)
    monkeypatch.setattr(graph, "MAX_REASONING_CALLS", 2)
    model = AsyncMock(return_value=tool_batch("search", 1))
    monkeypatch.setattr(graph, "llm", SimpleNamespace(ainvoke=model))
    monkeypatch.setattr(graph, "llm_plain", FakeListChatModel(responses=["Glebe is in Sydney."]))

    assert chat("Tell me about the suburb of Glebe.").text == "Glebe is in Sydney."
    model.assert_awaited_once()
    data_api.assert_awaited_once()


def test_deadline_can_expire_before_the_graph_starts(chat, server_module, monkeypatch):
    async def slow_guard(_message):
        await Event().wait()

    graph = SimpleNamespace(astream_events=AsyncMock())
    monkeypatch.setattr(server_module.server.state, "graph", graph)
    monkeypatch.setattr(server_module, "allow_message", slow_guard)
    monkeypatch.setattr(server_module, "CHAT_TIMEOUT_SECONDS", 0.05)

    assert chat("What about Glebe?").status_code == 504
    graph.astream_events.assert_not_called()


def test_stream_deadline_cancels_a_tool_and_the_thread_can_continue(chat, server_module, monkeypatch):
    graph = import_module("graph")
    tool_cancelled = False

    async def slow_tool(*args, **kwargs):
        nonlocal tool_cancelled
        try:
            await Event().wait()
        finally:
            tool_cancelled = True

    async def next_answer(messages):
        assert not any(isinstance(message, ToolMessage) for message in messages)
        assert not any(getattr(message, "tool_calls", None) for message in messages)
        return AIMessage(content="Glebe is in Sydney.")

    monkeypatch.setattr(import_module("tools"), "_get", slow_tool)
    model = AsyncMock(return_value=tool_batch("unfinished", 1))
    monkeypatch.setattr(graph, "llm", SimpleNamespace(ainvoke=model))
    monkeypatch.setattr(server_module, "CHAT_TIMEOUT_SECONDS", 0.3)

    response = chat("Tell me about the suburb of Glebe.")
    assert "timed out" in response.text
    assert tool_cancelled

    model.reset_mock(side_effect=True)
    model.side_effect = next_answer
    assert chat("Tell me about the suburb of Glebe.").status_code == 200
    model.assert_awaited_once()
