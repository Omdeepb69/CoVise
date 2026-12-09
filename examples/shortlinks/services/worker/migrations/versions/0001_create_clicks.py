"""Create the clicks table.

Revision ID: 0001
Revises:
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "clicks",
        sa.Column("message_id", sa.String(length=64), nullable=False),
        sa.Column("code", sa.String(length=16), nullable=False),
        sa.Column("clicked_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("message_id", name="pk_clicks"),
        schema="worker",
    )
    op.create_index("ix_clicks_code", "clicks", ["code"], schema="worker")


def downgrade() -> None:
    op.drop_index("ix_clicks_code", table_name="clicks", schema="worker")
    op.drop_table("clicks", schema="worker")
