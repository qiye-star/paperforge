"""platform_tenant

Revision ID: 0003
Revises: 0002
Create Date: 2026-09-22

Seeds the single platform tenant row (docs/rebuild/04 decision 1): the
platform-wide public question bank is modeled as questions.visibility='public'
under this one tenant, not as a nullable tenant_id -- tenant_id stays NOT NULL
on every business table, no exceptions.

The id is inlined as a literal, not imported from jianti_core.types.
PLATFORM_TENANT_ID -- a migration is a frozen historical snapshot; importing
live application code into it means a later edit to that constant silently
rewrites history. The two are kept in sync by
tests/unit/test_integrity.py::test_platform_tenant_id_matches_migration_literal.
"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0003"
down_revision: str | Sequence[str] | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Keep this literal identical to jianti_core.types.PLATFORM_TENANT_ID.
PLATFORM_TENANT_ID = "00000000-0000-0000-0000-000000000001"


def upgrade() -> None:
    op.execute(
        f"""
        INSERT INTO tenants (id, name, kind, status, casdoor_org, created_at, updated_at)
        VALUES ('{PLATFORM_TENANT_ID}', '平台公共题库', 'platform', 'active', NULL, now(), now())
        """  # noqa: S608 -- literal is a fixed constant, not user input
    )


def downgrade() -> None:
    op.execute(f"DELETE FROM tenants WHERE id = '{PLATFORM_TENANT_ID}'")  # noqa: S608
