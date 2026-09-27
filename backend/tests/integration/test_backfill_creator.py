"""``jianti-admin backfill-creator``：补齐 ``POST /documents`` 修复前漏记的上传者
（「模型用量没有变化」的历史数据）。

只测 ``jianti_adapters.admin.backfill_creator`` 的两个函数（与 ``test_reprice.py`` 同一做法，
直接用 ``db_session``）。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import UUID

import pytest
from sqlalchemy import select

from jianti_adapters.admin.backfill_creator import (
    BackfillTargetError,
    apply_backfill_plan,
    build_backfill_plan,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.ingestion import Document
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose
from tests.integration._seed import SeedFactory


async def _usage(
    seed: SeedFactory, tenant_id: UUID, *, document_id: UUID | None, user_id: UUID | None
) -> UsageRecord:
    row = UsageRecord(
        tenant_id=tenant_id,
        user_id=user_id,
        model_profile_id=None,
        scope=ModelProfileScope.PERSONAL,
        purpose=UsagePurpose.PAGE_EXTRACTION,
        provider="openai-chat-completions",
        model="vision-a",
        document_id=document_id,
        input_tokens=100,
        output_tokens=20,
        cached_input_tokens=0,
        cached_output_tokens=0,
        cost_cny=Decimal("0.01"),
    )
    seed.session.add(row)
    await seed.session.flush()
    return row


async def test_backfill_fills_only_null_creators_in_the_given_tenant(seed: SeedFactory) -> None:
    school = await seed.tenant(kind="school")
    teacher = await seed.user()
    other_teacher = await seed.user()
    await seed.tenant_member(school, teacher)
    await seed.tenant_member(school, other_teacher)
    elsewhere = await seed.tenant(kind="school")

    orphan = await seed.document(school.id)
    section = await seed.section(orphan)
    orphan_question = await seed.question(orphan, section, "1")
    orphan_usage = await _usage(seed, school.id, document_id=orphan.id, user_id=None)

    owned = await seed.document(school.id, created_by=other_teacher.id)
    owned_usage = await _usage(seed, school.id, document_id=owned.id, user_id=None)
    connection_test = await _usage(seed, school.id, document_id=None, user_id=None)
    foreign = await seed.document(elsewhere.id)

    plan = await build_backfill_plan(seed.session, tenant_id=school.id, user_id=teacher.id)
    assert (plan.documents, plan.questions, plan.usage_records) == (1, 1, 1)

    done = await apply_backfill_plan(seed.session, plan)
    assert (done.documents, done.questions, done.usage_records) == (1, 1, 1)

    async def created_by(document_id: UUID) -> UUID | None:
        stmt = select(Document.created_by).where(Document.id == document_id)
        return (await seed.session.execute(stmt)).scalar_one()

    assert await created_by(orphan.id) == teacher.id
    assert await created_by(owned.id) == other_teacher.id  # 已有上传者的不动
    assert await created_by(foreign.id) is None  # 别的租户不动
    question_creator = (
        await seed.session.execute(select(Question.created_by).where(Question.id == orphan_question.id))
    ).scalar_one()
    assert question_creator == teacher.id
    rows = (
        await seed.session.execute(
            select(UsageRecord.id, UsageRecord.user_id).where(
                UsageRecord.id.in_([orphan_usage.id, owned_usage.id, connection_test.id])
            )
        )
    ).all()
    users: dict[UUID, UUID | None] = {row[0]: row[1] for row in rows}
    assert users[orphan_usage.id] == teacher.id
    # 只补挂在「原本没有上传者」的文档上的用量：别人上传的文档、不挂文档的用量都不猜。
    assert users[owned_usage.id] is None
    assert users[connection_test.id] is None

    again = await build_backfill_plan(seed.session, tenant_id=school.id, user_id=teacher.id)
    assert (again.documents, again.questions, again.usage_records) == (0, 0, 0)


async def test_unlinked_worker_usage_is_only_filled_on_request(seed: SeedFactory) -> None:
    school = await seed.tenant(kind="school")
    teacher = await seed.user()
    await seed.tenant_member(school, teacher)
    unlinked = await _usage(seed, school.id, document_id=None, user_id=None)  # 文档已删的识题用量

    plain = await build_backfill_plan(seed.session, tenant_id=school.id, user_id=teacher.id)
    assert plain.usage_records == 0
    plan = await build_backfill_plan(
        seed.session, tenant_id=school.id, user_id=teacher.id, include_unlinked_usage=True
    )
    assert plan.usage_records == 1
    done = await apply_backfill_plan(seed.session, plan)
    assert done.usage_records == 1
    await seed.session.refresh(unlinked)
    assert unlinked.user_id == teacher.id


async def test_backfill_refuses_a_user_who_is_not_an_uploader_of_the_tenant(seed: SeedFactory) -> None:
    school = await seed.tenant(kind="school")
    student = await seed.user()
    stranger = await seed.user()
    disabled = await seed.user()
    await seed.tenant_member(school, student, role="student")
    await seed.tenant_member(school, disabled, status="disabled")

    for user in (student, stranger, disabled):
        with pytest.raises(BackfillTargetError):
            await build_backfill_plan(seed.session, tenant_id=school.id, user_id=user.id)
