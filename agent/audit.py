"""Best-effort audit writes for security events, with only event metadata."""

import hmac
import logging
import os

logger = logging.getLogger(__name__)
SECURITY_LAYERS = {"regex", "classifier", "classifier_unavailable", "canary"}


def account_pseudonym(user_id: str) -> str | None:
    secret = os.getenv("AI_AUDIT_HASH_KEY")
    if not secret:
        return None
    digest = hmac.digest(secret.encode(), user_id.encode(), "sha256").hex()
    return f"hmac-sha256:{digest}"


async def log_security_event(pool, *, user_id: str, layer: str) -> None:
    """Record an allowed event type and an optional pseudonymous account tag."""
    if pool is None or layer not in SECURITY_LAYERS:
        return
    try:
        async with pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    insert into public.ai_security_events (user_hash, layer)
                    values (%s, %s)
                    """,
                    (account_pseudonym(user_id), layer),
                )
    except Exception as error:
        logger.warning("Security event audit write failed (%s)", type(error).__name__)
