"""HTTP routes for api. This file is yours: Covise created it once and never overwrites it.

Dependencies come from gen/deps.py and publishers from gen/messaging.py; both
update automatically when you change connections on the diagram.
"""
import secrets
import string
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, HttpUrl
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.models import Link
from gen.deps import CacheRedis, DbSession
from gen.logging import get_logger
from gen.messaging import publish_clicks
from gen.resources import resources

router = APIRouter()
log = get_logger(__name__)

ALPHABET = string.ascii_letters + string.digits  # 62 symbols
CODE_LENGTH = 7  # 62**7 is about 3.5 trillion codes, so random collisions are rare
LINK_TTL = 24 * 3600  # links never change, so they can stay cached for a long time


def new_code() -> str:
    return "".join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))


def cache_key(code: str) -> str:
    return f"{resources.cache_key_prefix}link:{code}"


@router.get("/")
async def index() -> dict[str, str]:
    return {"service": "api", "status": "ok"}


class LinkIn(BaseModel):
    url: HttpUrl


class LinkOut(BaseModel):
    code: str
    url: str
    short_url: str


@router.post("/links", status_code=status.HTTP_201_CREATED)
async def create_link(body: LinkIn, session: DbSession, request: Request) -> LinkOut:
    """Store a new short code. The primary key rejects a duplicate code; on that rare
    collision, try another code instead of checking first (check-then-insert races)."""
    for _ in range(3):
        link = Link(code=new_code(), url=str(body.url))
        session.add(link)
        try:
            await session.commit()
        except IntegrityError:
            await session.rollback()
            continue
        return LinkOut(code=link.code, url=link.url, short_url=f"{request.base_url}{link.code}")
    raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Could not allocate a code, try again")


@router.get("/links/{code}")
async def link_stats(code: str, session: DbSession) -> dict[str, object]:
    """The link and how many clicks the worker has counted so far.

    Clicks are counted in the background, so this number trails reality by a moment:
    eventual consistency. Reading worker.clicks from here couples api to the worker's
    table; that is the "shared database" finding in the design review.
    """
    link = await session.get(Link, code)
    if link is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown code")
    clicks = await session.scalar(text("SELECT count(*) FROM worker.clicks WHERE code = :code"), {"code": code})
    return {"code": code, "url": link.url, "clicks": clicks or 0}


@router.get("/{code}")
async def follow(code: str, session: DbSession, cache: CacheRedis) -> RedirectResponse:
    """The hot path. Cache-aside: Redis first, Postgres only on a miss.

    Then the click is handed to the queue instead of written here, so a redirect never
    waits on the analytics table.
    """
    url = await cache.get(cache_key(code))
    if url is None:
        link = await session.get(Link, code)
        if link is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown code")
        url = link.url
        await cache.set(cache_key(code), url, ex=LINK_TTL)
    try:
        # One id per click: if the broker delivers this message twice, the worker counts it once.
        await publish_clicks({"code": code, "at": datetime.now(UTC).isoformat()}, message_id=str(uuid.uuid4()))
    except Exception:
        # Losing one click count is better than failing the redirect: degrade, do not break.
        log.warning("click not recorded", code=code, exc_info=True)
    # 302, not 301: browsers cache a 301 forever and would stop coming back, so clicks go uncounted.
    return RedirectResponse(url, status_code=status.HTTP_302_FOUND)
