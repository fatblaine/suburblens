from graph import build_graph, CANARY, TurnBudgetExceeded
from langgraph.checkpoint.memory import MemorySaver
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg_pool import AsyncConnectionPool
from langchain_core.messages import HumanMessage
from pydantic import BaseModel
from psycopg import Error as PostgresError
from openai import APITimeoutError
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi import FastAPI, Request, Depends, HTTPException
from auth import require_registered_user
from guard import CLASSIFIER_UNAVAILABLE, allow_message
from audit import log_security_event
import os
import sys
import asyncio
import logging
from contextlib import aclosing, asynccontextmanager
from dotenv import load_dotenv
load_dotenv()

# Windows: psycopg async cannot run on the default ProactorEventLoop.
# Switch to a selector-based loop before anything creates an event loop.
if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())


DB_URI = os.environ.get("SUPABASE_DB_URL")
# Supabase's root CA. sslmode=verify-full checks the server certificate against it
# (plain "require" only encrypts, so an impostor server would still get the password).
SUPABASE_CA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "certs", "supabase-ca.crt")
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if DB_URI:
        # Supabase Session Pooler (5432) or Transaction Pooler (6543).
        # prepare_threshold=None disables prepared statements, which the
        # transaction pooler doesn't support; harmless on the session pooler.
        async with AsyncConnectionPool(
            conninfo=DB_URI,
            max_size=10,
            kwargs={"autocommit": True,
                    "prepare_threshold": None,
                    "sslmode": "verify-full", "sslrootcert": SUPABASE_CA},
        ) as pool:
            checkpointer = AsyncPostgresSaver(pool)
            await checkpointer.setup()      # idempotent: creates checkpoint tables on first run
            app.state.pool = pool
            app.state.graph = build_graph(checkpointer)
            yield
        return

    if os.getenv("FLY_APP_NAME") or os.getenv("AI_ALLOW_IN_MEMORY") != "1":
        raise RuntimeError("SUPABASE_DB_URL is required to enforce the AI daily quota.")
    # Local development can opt into memory-only history without a durable quota.
    app.state.pool = None
    app.state.graph = build_graph(MemorySaver())
    yield


server = FastAPI(lifespan=lifespan)

server.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        # Production domain. www is canonical; the apex 301s to it in Amplify,
        # but both are listed so a direct apex call is never blocked.
        "https://www.suburblensapp.com",
        "https://suburblensapp.com",
        # Amplify default domains — kept alive during the cutover.
        "https://main.d1yrvhzuhaioqy.amplifyapp.com",
        "https://dev.d1yrvhzuhaioqy.amplifyapp.com",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)


# Each registered user may ask at most this many questions per day (Sydney time).
DAILY_LIMIT = int(os.environ.get("AI_DAILY_LIMIT", "50"))
QUOTA_TIMEOUT_SECONDS = 5
CHAT_TIMEOUT_SECONDS = 60

# Reject oversized messages before any LLM cost. trim_messages only bounds the
# HISTORY sent to the model, not the current turn's input, so cap it here.
MAX_MESSAGE_CHARS = int(os.environ.get("AI_MAX_MESSAGE_CHARS", "2000"))


async def reserve_daily_quota(pool, user_id: str) -> bool:
    """Atomically reserve one request for the current Sydney day, up to the limit."""
    if DAILY_LIMIT <= 0:
        return False
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                insert into ai_usage (user_id, usage_date, count)
                values (%s, (now() at time zone 'Australia/Sydney')::date, 1)
                on conflict (user_id, usage_date)
                do update set count = ai_usage.count + 1
                where ai_usage.count < %s
                returning count
                """,
                (user_id, DAILY_LIMIT),
            )
            return await cur.fetchone() is not None


class ChatRequest(BaseModel):
    message: str
    thread_id: str = "default"


async def read_daily_quota(pool, user_id: str) -> dict:
    async with pool.connection() as conn:
        async with conn.cursor() as cur:
            await cur.execute(
                """
                with sydney_day as (
                    select (now() at time zone 'Australia/Sydney')::date as today
                )
                select coalesce(u.count, 0),
                       ((d.today + 1)::timestamp at time zone 'Australia/Sydney')
                from sydney_day d
                left join ai_usage u on u.usage_date = d.today and u.user_id = %s
                """,
                (user_id,),
            )
            used, resets_at = await cur.fetchone()
    limit = max(0, DAILY_LIMIT)
    return {"remaining": max(0, limit - used), "limit": limit, "resetsAt": resets_at.isoformat()}


@server.get("/chat/quota")
async def chat_quota(request: Request, user: dict = Depends(require_registered_user)):
    pool = request.app.state.pool
    headers = {"Cache-Control": "private, no-store"}
    if pool is not None:
        try:
            async with asyncio.timeout(QUOTA_TIMEOUT_SECONDS):
                quota = await read_daily_quota(pool, user["sub"])
            return JSONResponse(quota, headers=headers)
        except (PostgresError, TimeoutError):
            logger.exception("AI quota lookup failed")
    raise HTTPException(status_code=503, detail="Could not load the daily chat quota.", headers=headers)


@server.post("/chat")
async def chat(req: ChatRequest, request: Request, user: dict = Depends(require_registered_user)):
    # require_registered_user rejects missing/invalid tokens (401) and
    # anonymous guests (403) before we reach the graph.
    message = req.message.strip()
    if not message:
        raise HTTPException(status_code=400, detail="Message is empty.")
    if len(message) > MAX_MESSAGE_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"Message too long (max {MAX_MESSAGE_CHARS} characters).",
        )

    deadline = asyncio.get_running_loop().time() + CHAT_TIMEOUT_SECONDS
    pool = request.app.state.pool
    if pool is not None:
        # Reserve before the guard can incur any provider cost, including rejected turns.
        try:
            async with asyncio.timeout(QUOTA_TIMEOUT_SECONDS):
                reserved = await reserve_daily_quota(pool, user["sub"])
        except (PostgresError, TimeoutError):
            logger.exception("AI quota reservation failed")
            raise HTTPException(
                status_code=503, detail="The assistant is temporarily unavailable. Please try again.",
            ) from None
        if not reserved:
            raise HTTPException(
                status_code=429,
                detail=f"Daily limit of {DAILY_LIMIT} questions reached. Please try again tomorrow.",
            )

    # The classifier and graph share one request deadline.
    try:
        async with asyncio.timeout_at(deadline):
            guard = await allow_message(message)
            if not guard.allowed:
                await log_security_event(pool, user_id=user["sub"], layer=guard.layer)
    except TimeoutError:
        raise HTTPException(status_code=504, detail="The assistant timed out. Please try again.") from None
    if guard.layer == CLASSIFIER_UNAVAILABLE:
        raise HTTPException(status_code=503, detail="The assistant could not check your message. Please try again.")
    if not guard.allowed:
        async def refuse():
            yield ("I'm the SuburbLens suburb analyst — I can only help with "
                   "Australian suburbs (Sydney & Melbourne) and their census/crime "
                   "data. Ask me about a suburb's tenure, rent, education, languages, "
                   "birth countries, crime, or nearby areas.")
        return StreamingResponse(refuse(), media_type="text/plain")

    graph = request.app.state.graph
    safe_thread = f'{user["sub"]}::{req.thread_id[:64]}'
    config = {"configurable": {"thread_id": safe_thread}}
    input_state = {"messages": [HumanMessage(content=message)]}

    async def generate():
        # Layer 4: scan the stream for the hidden canary (a system-prompt leak
        # signal). Hold back a `tail` of canary length so the tag can't slip
        # through split across chunk boundaries; emit only confirmed-clean text.
        buffer = ""
        tail = len(CANARY)
        try:
            async with aclosing(graph.astream_events(input_state, config, version="v2")) as events:
                while True:
                    async with asyncio.timeout_at(deadline):
                        event = await anext(events, None)
                    if event is None:
                        break
                    if event["event"] != "on_chat_model_stream":
                        continue
                    # Only the answer node's tokens are visible to the user.
                    if event.get("metadata", {}).get("langgraph_node") != "llm":
                        continue
                    chunk = event["data"]["chunk"]
                    if not chunk.content:
                        continue
                    buffer += chunk.content
                    if CANARY in buffer:
                        async with asyncio.timeout_at(deadline):
                            await log_security_event(pool, user_id=user["sub"], layer="canary")
                        yield "\n\n[Response withheld.]"
                        return
                    if len(buffer) > tail:
                        yield buffer[:-tail]
                        buffer = buffer[-tail:]
        except (TimeoutError, APITimeoutError):
            yield "\n\n[The assistant timed out. Please try again.]"
            return
        except TurnBudgetExceeded:
            yield "\n\n[This question needs too many lookups. Please try a more specific question.]"
            return
        yield buffer

    return StreamingResponse(generate(), media_type="text/plain")


@server.get("/health")
async def health():
    return {"ok": True}
