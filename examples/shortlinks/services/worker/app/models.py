"""Database models for this worker. This file is yours: Covise never overwrites it.

After adding models, create a migration:
    alembic revision --autogenerate -m "describe the change"
"""
from datetime import datetime

from sqlalchemy import DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from gen.db import Base


class Click(Base):
    """One row per click. The message id is the primary key, so a redelivered message
    cannot be counted twice: this is what makes the handler idempotent."""

    __tablename__ = "clicks"

    message_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    code: Mapped[str] = mapped_column(String(16), index=True)
    clicked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
