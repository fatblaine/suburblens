"""Offline checks for the security audit write boundary."""

import asyncio
import hmac
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from audit import log_security_event


@pytest.fixture
def audit_store():
    execute = AsyncMock()

    @asynccontextmanager
    async def cursor():
        yield SimpleNamespace(execute=execute)

    @asynccontextmanager
    async def connection():
        yield SimpleNamespace(cursor=cursor)

    return SimpleNamespace(connection=connection), execute


def test_audit_persists_only_the_layer_and_keyed_pseudonym(audit_store, monkeypatch):
    pool, execute = audit_store
    monkeypatch.setenv("AI_AUDIT_HASH_KEY", "offline-test-key")
    user_id = "test-account-identifier"
    asyncio.run(log_security_event(pool, user_id=user_id, layer="classifier"))
    asyncio.run(log_security_event(pool, user_id=user_id, layer="canary"))

    expected = "hmac-sha256:" + hmac.digest(b"offline-test-key", user_id.encode(), "sha256").hex()
    for call, layer in zip(execute.await_args_list, ("classifier", "canary"), strict=True):
        query, parameters = call.args
        assert "(user_hash, layer)" in query
        assert "thread_id" not in query
        assert "snippet" not in query
        assert parameters == (expected, layer)


def test_audit_without_a_key_still_records_the_event(audit_store, monkeypatch):
    pool, execute = audit_store
    monkeypatch.delenv("AI_AUDIT_HASH_KEY", raising=False)
    asyncio.run(log_security_event(pool, user_id="test-account", layer="regex"))
    assert execute.await_args.args[1] == (None, "regex")


def test_audit_rejects_unrecognised_event_labels(audit_store):
    pool, execute = audit_store
    asyncio.run(log_security_event(pool, user_id="test-account", layer="arbitrary text"))
    execute.assert_not_awaited()


def test_audit_failure_logs_only_the_exception_type(audit_store, caplog):
    pool, execute = audit_store
    execute.side_effect = RuntimeError("private database detail")
    asyncio.run(log_security_event(pool, user_id="test-account", layer="canary"))
    assert "RuntimeError" in caplog.text
    assert "private database detail" not in caplog.text
