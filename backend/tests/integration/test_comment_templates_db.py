"""迁移 0018（13 追加需求「评语模板」）：``comment_templates`` 在真实 PostgreSQL 上的约束。

``tests/api`` 的 SQLite 也建唯一约束，但 CHECK 名、外键 CASCADE、仓储的 ``IntegrityError`` 兜底翻译
都要在真库上才算数。
"""

from __future__ import annotations

from uuid import uuid4

import pytest
from sqlalchemy import delete, func, insert, select, text

from jianti_adapters.db.models import CommentTemplate, User
from jianti_adapters.teaching.comment_templates_repository import CommentTemplateRepository
from jianti_core.errors import DuplicateNameError
from jianti_core.time import now
from jianti_domains.enums import CommentTemplateKind
from tests.integration._helpers import assert_violates, relation_exists
from tests.integration._seed import SeedFactory


def _row(tenant_id: object, owner_id: object, kind: str, body: str, position: int = 0) -> dict[str, object]:
    moment = now()
    return {
        "id": uuid4(),
        "tenant_id": tenant_id,
        "owner_id": owner_id,
        "kind": kind,
        "text": body,
        "position": position,
        "created_at": moment,
        "updated_at": moment,
    }


async def test_unique_owner_kind_text(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    teacher = await seed.user()
    await seed.session.execute(
        insert(CommentTemplate).values(_row(tenant.id, teacher.id, "question", "注意单位"))
    )

    await assert_violates(
        seed.session,
        insert(CommentTemplate).values(_row(tenant.id, teacher.id, "question", "注意单位", 1)),
        constraint="uq_comment_templates_owner_id_kind_text",
    )
    # 另一类、另一位教师都不冲突。
    other = await seed.user()
    await seed.session.execute(
        insert(CommentTemplate).values(_row(tenant.id, teacher.id, "submission", "注意单位"))
    )
    await seed.session.execute(
        insert(CommentTemplate).values(_row(tenant.id, other.id, "question", "注意单位"))
    )
    await seed.session.flush()


async def test_kind_check_rejects_unknown_value(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    teacher = await seed.user()
    await assert_violates(
        seed.session,
        text(
            "INSERT INTO comment_templates "
            "(id, tenant_id, owner_id, kind, text, position, created_at, updated_at) "
            "VALUES (:id, :t, :o, 'paper', 'x', 0, now(), now())"
        ).bindparams(id=uuid4(), t=tenant.id, o=teacher.id),
        constraint="ck_comment_templates_comment_templates_kind",
    )


async def test_deleting_owner_cascades(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    teacher = await seed.user()
    await seed.session.execute(
        insert(CommentTemplate).values(_row(tenant.id, teacher.id, "question", "注意单位"))
    )
    await seed.session.flush()

    await seed.session.execute(delete(User).where(User.id == teacher.id))
    await seed.session.flush()

    count = await seed.session.scalar(
        select(func.count()).select_from(CommentTemplate).where(CommentTemplate.owner_id == teacher.id)
    )
    assert count == 0


async def test_repository_translates_integrity_error_to_duplicate(seed: SeedFactory) -> None:
    """同一位教师在两所学校：重名检查只看本租户，跨租户的同文字撞上唯一约束，翻成同一个 409。"""
    home = await seed.tenant(kind="school")
    other = await seed.tenant(kind="school")
    teacher = await seed.user()
    await CommentTemplateRepository(seed.session, other.id, teacher.id).create(
        CommentTemplateKind.QUESTION, "注意单位"
    )

    nested = await seed.session.begin_nested()
    try:
        with pytest.raises(DuplicateNameError):
            await CommentTemplateRepository(seed.session, home.id, teacher.id).create(
                CommentTemplateKind.QUESTION, " 注意单位 "
            )
    finally:
        await nested.rollback()


async def test_listing_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_comment_templates_tenant_id_owner_id_kind_position")
