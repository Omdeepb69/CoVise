"""Message handlers for worker. This file is yours: Covise created it once and never overwrites it.

Delivery is at-least-once: after a crash or retry the same message can arrive
again, so every handler must be idempotent. Use ctx.message_id to detect repeats,
or make the work naturally repeatable (upserts, "set" rather than "increment").
Use connections from gen.resources, for example: async with resources.db_sessions() as session.
"""
from datetime import datetime
from typing import Any

from sqlalchemy.dialects.postgresql import insert

from app.models import Click
from gen.context import MessageContext
from gen.logging import get_logger
from gen.resources import resources

log = get_logger(__name__)


async def handle_clicks(payload: dict[str, Any], ctx: MessageContext) -> None:
    """One message from queue "clicks" on mq, published by api.

    Raise to retry (with backoff, up to 3 times) and then dead-letter.
    """
    if not ctx.message_id:
        raise ValueError("click without a message id cannot be deduplicated")
    statement = (
        insert(Click)
        .values(message_id=ctx.message_id, code=payload["code"], clicked_at=datetime.fromisoformat(payload["at"]))
        .on_conflict_do_nothing(index_elements=["message_id"])
    )
    async with resources.db_sessions() as session:
        result = await session.execute(statement)
        await session.commit()
    if result.rowcount == 0:
        log.info("duplicate click ignored", code=payload["code"], attempt=ctx.attempt)
    else:
        log.info("click counted", code=payload["code"])
