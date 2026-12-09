"""Database models. This file is yours: Covise created it once and never overwrites it.

After changing models, create a migration:
    alembic revision --autogenerate -m "describe the change"
"""
from datetime import datetime

from sqlalchemy import DateTime, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from gen.db import Base


class Link(Base):
    """A short code and the URL it points to. Rows never change after they are created."""

    __tablename__ = "links"

    code: Mapped[str] = mapped_column(String(16), primary_key=True)
    url: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
