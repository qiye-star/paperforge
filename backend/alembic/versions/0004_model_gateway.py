"""model gateway

Revision ID: 0004
Revises: 0003
Create Date: 2026-09-23

docs/rebuild/07 (model gateway & usage metering) reconciled against the
already-shipped 04 schema (see that doc's "执行记录 / 裁决" section for the
full reasoning). Four changes, all on the two tables 04 already built:

1. ``usage_records.scope`` -- snapshots the calling ``model_profiles.scope``
   at call time. ``model_profile_id`` has no FK (by design, so a deleted
   profile's usage rows survive for billing), so this can't be recovered by
   joining later; and scope is itself a mutable column on model_profiles, so
   a join would read the *current* value, not the value at call time --
   exactly the mistake the other four price columns on this table already
   avoid by being snapshotted. Written as ``String(32)`` + a hand-written
   CHECK (not an inline ``sa.Enum``) so the constraint is unambiguous on an
   ALTER rather than depending on how a given SQLAlchemy/driver version
   renders an Enum type inside ``ADD COLUMN``.
2. ``usage_records.purpose`` CHECK rebuilt to add ``connection_test`` (the
   real literal from the old system's
   ``app/api/model-profiles/test/route.ts:36``, not docs/rebuild/07's
   shorthand ``probe``) -- connection-test calls go through the real
   multimodal path and cost real tokens, so they get billed like any other
   call.
3. ``model_profiles.created_by`` -- the shipped table has no column
   recording which teacher owns a ``scope='personal'`` profile, so the
   "teacher: restricted to own resources" access rule
   (``jianti_domains.billing.access``) has nothing to check against.
4. ``model_profiles``' single ``UNIQUE(tenant_id, display_name)`` is split
   into two partial unique indexes. Post-(3), a school with two teachers who
   both want to name their personal profile "默认视觉模型" would collide on
   the old constraint. ``created_by IS NULL`` covers platform/tenant scope
   (school-wide uniqueness); ``created_by IS NOT NULL`` covers personal scope
   (unique per teacher, not across the whole school).

Each ``op.execute()`` is exactly one statement (asyncpg rejects multi-statement
prepared strings; see 0002's docstring), and none of the SQL is f-string
built (ruff S608 -- these are fixed literals, not user input, but the rule is
mechanical).
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0004"
down_revision: str | Sequence[str] | None = "0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # -- model_profiles.created_by --------------------------------------
    op.add_column("model_profiles", sa.Column("created_by", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_model_profiles_created_by_users"),
        "model_profiles",
        "users",
        ["created_by"],
        ["id"],
        ondelete="SET NULL",
    )

    # -- split the display_name uniqueness in two ------------------------
    op.drop_constraint(
        op.f("uq_model_profiles_tenant_id_display_name"), "model_profiles", type_="unique"
    )
    op.create_index(
        "uq_model_profiles_tenant_id_display_name_shared",
        "model_profiles",
        ["tenant_id", "display_name"],
        unique=True,
        postgresql_where=sa.text("created_by IS NULL"),
    )
    op.create_index(
        "uq_model_profiles_tenant_id_created_by_display_name",
        "model_profiles",
        ["tenant_id", "created_by", "display_name"],
        unique=True,
        postgresql_where=sa.text("created_by IS NOT NULL"),
    )

    # -- usage_records.scope: nullable -> backfill -> not null -> CHECK -
    # Written as the three-step form even though this table is empty on a
    # fresh install: a migration is a frozen historical snapshot, not
    # something that gets to assume the table it runs against is empty.
    op.add_column("usage_records", sa.Column("scope", sa.String(length=32), nullable=True))
    op.execute("UPDATE usage_records SET scope = 'platform' WHERE scope IS NULL")
    op.alter_column("usage_records", "scope", nullable=False)
    op.execute(
        "ALTER TABLE usage_records ADD CONSTRAINT ck_usage_records_usage_records_scope "
        "CHECK (scope IN ('platform', 'tenant', 'personal'))"
    )

    # -- usage_records.purpose: add connection_test to the CHECK ---------
    op.execute("ALTER TABLE usage_records DROP CONSTRAINT ck_usage_records_usage_records_purpose")
    op.execute(
        "ALTER TABLE usage_records ADD CONSTRAINT ck_usage_records_usage_records_purpose "
        "CHECK (purpose IN ('page_extraction', 'variation_generation', 'variation_review', "
        "'submission_grading', 'connection_test'))"
    )


def downgrade() -> None:
    # -- usage_records.purpose: drop connection_test rows before the old ---
    # CHECK goes back on, otherwise the ADD CONSTRAINT below fails against
    # any row this stage wrote.
    op.execute("ALTER TABLE usage_records DROP CONSTRAINT ck_usage_records_usage_records_purpose")
    op.execute("DELETE FROM usage_records WHERE purpose = 'connection_test'")
    op.execute(
        "ALTER TABLE usage_records ADD CONSTRAINT ck_usage_records_usage_records_purpose "
        "CHECK (purpose IN ('page_extraction', 'variation_generation', 'variation_review', "
        "'submission_grading'))"
    )

    # -- usage_records.scope ----------------------------------------------
    op.execute("ALTER TABLE usage_records DROP CONSTRAINT ck_usage_records_usage_records_scope")
    op.drop_column("usage_records", "scope")

    # -- model_profiles: restore the single unique constraint --------------
    op.drop_index(
        "uq_model_profiles_tenant_id_created_by_display_name",
        table_name="model_profiles",
        postgresql_where=sa.text("created_by IS NOT NULL"),
    )
    op.drop_index(
        "uq_model_profiles_tenant_id_display_name_shared",
        table_name="model_profiles",
        postgresql_where=sa.text("created_by IS NULL"),
    )
    op.create_unique_constraint(
        op.f("uq_model_profiles_tenant_id_display_name"), "model_profiles", ["tenant_id", "display_name"]
    )

    # -- model_profiles.created_by ------------------------------------------
    op.drop_constraint(
        op.f("fk_model_profiles_created_by_users"), "model_profiles", type_="foreignkey"
    )
    op.drop_column("model_profiles", "created_by")
