"""Remember the order of generated reading bookmarks independently of editable notes."""

import sqlalchemy as sa
from alembic import op

revision = "0028"
down_revision = "0027"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("bookmarks", sa.Column("volume_number", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("bookmarks", "volume_number")
