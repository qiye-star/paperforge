"""阶段 14 迁移 0021 新增约束（打真实 Postgres）：邀请 pending 唯一、平台默认模型唯一、

预设版本唯一 / version>=1、采纳反查唯一、租户软删除列、tag_catalog 自引用、审计表 RESTRICT。
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import uuid4

from sqlalchemy import delete, insert, select, text, update

from jianti_adapters.db.models import (
    AuditLog,
    Invitation,
    ModelProfile,
    PaperPresetVersion,
    Question,
    Tenant,
)
from jianti_adapters.db.models.bank import TagCatalog
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from tests.integration._helpers import assert_violates
from tests.integration._seed import SeedFactory


def _invitation(tenant_id: Any, email: str, status: str = "pending") -> dict[str, Any]:
    return {
        "id": uuid4(),
        "tenant_id": tenant_id,
        "email": email,
        "role": "teacher",
        "token_hash": uuid4().hex + uuid4().hex,
        "status": status,
        "expires_at": now() + timedelta(days=7),
        "created_at": now(),
        "updated_at": now(),
    }


async def test_invitation_pending_unique_per_tenant_email(seed: SeedFactory) -> None:
    tenant = await seed.tenant()
    await seed.session.execute(insert(Invitation).values(_invitation(tenant.id, "a@example.com")))
    await assert_violates(
        seed.session,
        insert(Invitation).values(_invitation(tenant.id, "a@example.com")),
        constraint="uq_invitations_tenant_id_email_pending",
    )
    # 非 pending 不占位；换租户也不冲突
    await seed.session.execute(insert(Invitation).values(_invitation(tenant.id, "a@example.com", "revoked")))
    other = await seed.tenant()
    await seed.session.execute(insert(Invitation).values(_invitation(other.id, "a@example.com")))


async def test_invitation_token_hash_unique(seed: SeedFactory) -> None:
    tenant = await seed.tenant()
    first = _invitation(tenant.id, "b@example.com")
    await seed.session.execute(insert(Invitation).values(first))
    dup = _invitation(tenant.id, "c@example.com") | {"token_hash": first["token_hash"]}
    await assert_violates(
        seed.session, insert(Invitation).values(dup), constraint="uq_invitations_token_hash"
    )


async def test_invitation_status_check(seed: SeedFactory) -> None:
    tenant = await seed.tenant()
    # ORM 的 Enum 会先拒绝非法值，要打到数据库的 CHECK 必须走原生 SQL。
    bad = text(
        "INSERT INTO invitations (id, tenant_id, email, role, token_hash, status, expires_at, created_at, "
        "updated_at) VALUES (:id, :tenant_id, 'd@example.com', 'teacher', :token_hash, 'bogus', :expires_at, "
        ":created_at, :updated_at)"
    ).bindparams(
        id=uuid4(),
        tenant_id=tenant.id,
        token_hash=uuid4().hex + uuid4().hex,
        expires_at=now() + timedelta(days=7),
        created_at=now(),
        updated_at=now(),
    )
    await assert_violates(seed.session, bad, constraint="ck_invitations_invitations_status")


def _model_profile(name: str, *, is_default: bool) -> dict[str, Any]:
    return {
        "id": uuid4(),
        "tenant_id": PLATFORM_TENANT_ID,
        "display_name": name,
        "provider": "openai-chat-completions",
        "scope": "platform",
        "base_url": "http://x",
        "model": "m",
        "is_default": is_default,
        "created_at": now(),
        "updated_at": now(),
    }


async def test_only_one_platform_default_model(seed: SeedFactory) -> None:
    session = seed.session
    await session.execute(
        update(ModelProfile).where(ModelProfile.scope == "platform").values(is_default=False)
    )
    await session.execute(insert(ModelProfile).values(_model_profile("d1", is_default=True)))
    await session.execute(insert(ModelProfile).values(_model_profile("d2", is_default=False)))
    await assert_violates(
        session,
        insert(ModelProfile).values(_model_profile("d3", is_default=True)),
        constraint="uq_model_profiles_platform_default",
    )


async def test_preset_version_unique_and_positive(seed: SeedFactory) -> None:
    def row(version: int) -> dict[str, Any]:
        return {
            "id": uuid4(),
            "tenant_id": PLATFORM_TENANT_ID,
            "key": "classroom_quiz",
            "version": version,
            "definition": {},
            "status": "draft",
            "created_at": now(),
            "updated_at": now(),
        }

    await seed.session.execute(insert(PaperPresetVersion).values(row(1)))
    await assert_violates(
        seed.session,
        insert(PaperPresetVersion).values(row(1)),
        constraint="uq_paper_preset_versions_tenant_id_key_version",
    )
    await assert_violates(
        seed.session,
        insert(PaperPresetVersion).values(row(0)),
        constraint="ck_paper_preset_versions_version_positive",
    )


async def test_adopted_from_id_unique_when_set(seed: SeedFactory) -> None:
    bundle = await seed.bundle()
    source = await seed.question(bundle.document, bundle.section, "1")
    first = await seed.question(bundle.document, bundle.section, "2")
    second = await seed.question(bundle.document, bundle.section, "3")
    await seed.session.execute(
        update(Question).where(Question.id == first.id).values(adopted_from_id=source.id)
    )
    await assert_violates(
        seed.session,
        update(Question).where(Question.id == second.id).values(adopted_from_id=source.id),
        constraint="uq_questions_adopted_from_id",
    )


async def test_tenant_deleted_at_and_tag_catalog_hierarchy(seed: SeedFactory) -> None:
    tenant = await seed.tenant()
    await seed.session.execute(update(Tenant).where(Tenant.id == tenant.id).values(deleted_at=now()))
    deleted = (
        await seed.session.execute(select(Tenant.deleted_at).where(Tenant.id == tenant.id))
    ).scalar_one()
    assert deleted is not None

    parent_id, child_id = uuid4(), uuid4()
    base = {"tenant_id": tenant.id, "subject": "math", "stage": "junior", "created_at": now()}
    await seed.session.execute(insert(TagCatalog).values(id=parent_id, name="p", **base))
    await seed.session.execute(insert(TagCatalog).values(id=child_id, name="c", parent_id=parent_id, **base))
    await seed.session.execute(delete(TagCatalog).where(TagCatalog.id == parent_id))
    remaining = (
        await seed.session.execute(select(TagCatalog.parent_id).where(TagCatalog.id == child_id))
    ).scalar_one()
    assert remaining is None


async def test_audit_log_tenant_restrict(seed: SeedFactory) -> None:
    tenant = await seed.tenant()
    await seed.session.execute(
        insert(AuditLog).values(
            id=uuid4(),
            tenant_id=tenant.id,
            actor_pool="ops",
            action="tenant.create",
            target_type="tenant",
            detail={},
            created_at=now(),
        )
    )
    await assert_violates(
        seed.session,
        delete(Tenant).where(Tenant.id == tenant.id),
        constraint="fk_audit_logs_tenant_id_tenants",
    )
