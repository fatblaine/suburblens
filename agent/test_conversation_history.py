"""Offline checks for the trust boundary and message history across chat turns."""

import asyncio
import json
from importlib import import_module
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver


BOX_HILL_SUMMARY = json.dumps({
    "suburbs": [{"name": "Box Hill South", "sal_code": "20322", "state": "VIC"}],
    "facts": [{"sal_code": "20322", "metric": "rented_pct", "value": 45.2, "year": 2021}],
})
COMPARISON = "Compare the 2021 rented shares of Glebe and Ashfield, in that order."
COMPARISON_ANSWER = "Glebe was 59% rented and Ashfield was 43.9% rented."
FOLLOW_UP = "What was the 2016 rented share in the second suburb I mentioned?"


@pytest.fixture
def graph_module(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "offline-placeholder")
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "false")
    return import_module("graph")


def test_comparison_survives_summary_and_is_in_the_follow_up_prompt(graph_module, monkeypatch):
    model = AsyncMock(side_effect=[AIMessage(content=COMPARISON_ANSWER), AIMessage(content="Ashfield.")])
    summarizer = AsyncMock(return_value=AIMessage(content=BOX_HILL_SUMMARY))
    monkeypatch.setattr(graph_module, "llm", SimpleNamespace(ainvoke=model))
    monkeypatch.setattr(graph_module, "llm_plain", SimpleNamespace(ainvoke=summarizer))
    monkeypatch.setattr(graph_module, "SUMMARY_THRESHOLD", 5)
    graph = graph_module.build_graph(MemorySaver())
    config = {"configurable": {"thread_id": "suburb-comparison"}}

    async def run_turns():
        first = await graph.ainvoke({"messages": [
            HumanMessage(content="What is the rented share in Box Hill South?"),
            AIMessage(content="It was 45.2% in 2021."),
            HumanMessage(content="Which suburbs are near Glebe?"),
            AIMessage(content="Forest Lodge is nearby."),
            HumanMessage(content=COMPARISON),
        ]}, config)
        await graph.ainvoke({"messages": [HumanMessage(content=FOLLOW_UP)]}, config)
        return first

    first = asyncio.run(run_turns())
    assert COMPARISON in [message.content for message in first["messages"] if isinstance(message, HumanMessage)]
    summary_prompt = summarizer.await_args_list[0].args[0]
    assert isinstance(summary_prompt[0], SystemMessage)
    assert isinstance(summary_prompt[1], HumanMessage)
    older_transcript = json.loads(summary_prompt[1].content)["transcript"]
    assert [message["content"] for message in older_transcript] == [
        "What is the rented share in Box Hill South?", "It was 45.2% in 2021.",
    ]

    prompt = model.await_args_list[1].args[0]
    assert isinstance(prompt[0], SystemMessage)
    assert "Box Hill South" not in prompt[0].content
    assert isinstance(prompt[1], HumanMessage)
    assert "Box Hill South" in prompt[1].content
    assert [message.content for message in prompt[-3:]] == [COMPARISON, COMPARISON_ANSWER, FOLLOW_UP]


@pytest.mark.parametrize("summary", [
    "A free-form summary from an older deployment",
    '{"suburbs":[],"facts":[],"notes":"A free-form field"}',
    '{"suburbs":[],"facts":[{"sal_code":"20322","metric":"rented_pct","value":"45.2"}]}',
])
def test_legacy_or_invalid_summary_is_not_sent_to_the_model(graph_module, monkeypatch, summary):
    model = AsyncMock(return_value=AIMessage(content="Glebe is in Sydney."))
    monkeypatch.setattr(graph_module, "llm", SimpleNamespace(ainvoke=model))
    question = HumanMessage(content="Where is Glebe?")

    asyncio.run(graph_module.llm_node({
        "messages": [question], "summary": summary, "reasoning_calls": 0, "tool_calls_used": 0,
    }))

    prompt = model.await_args.args[0]
    assert [type(message) for message in prompt] == [SystemMessage, HumanMessage]
    assert prompt[-1] == question


def test_invalid_summary_does_not_remove_older_messages(graph_module, monkeypatch):
    summarizer = AsyncMock(return_value=AIMessage(content='{"suburbs":[],"facts":[],"notes":"An extra field"}'))
    monkeypatch.setattr(graph_module, "llm_plain", SimpleNamespace(ainvoke=summarizer))
    messages = [HumanMessage(content=f"Question {index}") for index in range(3)]
    assert asyncio.run(graph_module.summarize_node({"messages": messages, "summary": BOX_HILL_SUMMARY})) == {}


def test_summary_reuses_crime_rate_with_population_reference_date(graph_module, monkeypatch):
    facts = {
        "suburbs": [{"name": "Glebe", "sal_code": "11703", "state": "NSW"}],
        "facts": [{
            "sal_code": "11703", "metric": "crime_incidents_per_100k", "value": 250.5,
            "year": 2026, "population_date": "2025-06-30",
        }],
    }
    encoded = json.dumps(facts)
    summarizer = AsyncMock(return_value=AIMessage(content=encoded))
    monkeypatch.setattr(graph_module, "llm_plain", SimpleNamespace(ainvoke=summarizer))
    messages = [HumanMessage(content=f"Question {index}", id=str(index)) for index in range(3)]

    updated = asyncio.run(graph_module.summarize_node({"messages": messages, "summary": encoded}))

    prompt = json.loads(summarizer.await_args.args[0][-1].content)
    expected = facts | {
        "facts": [{**facts["facts"][0], "category": None}],
    }
    assert prompt["previous_summary"] == expected
    assert json.loads(updated["summary"]) == expected


def test_large_old_tool_result_does_not_hide_the_ordered_comparison(graph_module, monkeypatch):
    model = AsyncMock(return_value=AIMessage(content="Ashfield."))
    monkeypatch.setattr(graph_module, "llm", SimpleNamespace(ainvoke=model))
    messages = [
        HumanMessage(content=COMPARISON),
        AIMessage(content="", tool_calls=[
            {"name": "search_suburb", "args": {"name": "Ashfield"}, "id": "lookup"},
        ]),
        ToolMessage(content="Historical census results. " * 600, tool_call_id="lookup"),
        AIMessage(content=COMPARISON_ANSWER),
        HumanMessage(content=FOLLOW_UP),
    ]

    asyncio.run(graph_module.llm_node({"messages": messages, "reasoning_calls": 0, "tool_calls_used": 0}))

    assert [message.content for message in model.await_args.args[0][1:]] == [
        COMPARISON, COMPARISON_ANSWER, FOLLOW_UP,
    ]
