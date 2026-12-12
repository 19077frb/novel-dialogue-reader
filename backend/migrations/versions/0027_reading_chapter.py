"""Disambiguate reading positions shared by image-only chapters."""

import sqlalchemy as sa
from alembic import op

revision = "0027"
down_revision = "0026"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("books", sa.Column("read_position_chapter_id", sa.String(36), nullable=True))


def downgrade() -> None:
    op.drop_column("books", "read_position_chapter_id")
