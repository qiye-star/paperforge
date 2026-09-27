"""10f §4.3：删掉主版本所在的文档（真实 PostgreSQL 的级联与 RESTRICT）与 ``jianti-admin backfill-merge``。

内存 SQLite 的 api 测试没开外键，这两件事只能在这里验：
``question_merge_groups.main_question_id → questions`` 是 RESTRICT——不先换主版本，删文档会被数据库拒掉；
先 ``leave_groups_for_document`` 再删，接任的那份拿到老师在题库里看到（改过）的内容。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from jianti_adapters.admin.backfill_merge import run_merge_backfill
from jianti_adapters.bank.question_groups import enter_bank_for_document, leave_groups_for_document
from jianti_adapters.db.models.bank import Question, QuestionMergeGroup
from jianti_adapters.db.models.identity import Tenant, User
from jianti_adapters.db.models.ingestion import Document
from tests.integration._seed import SeedFactory

_STEM = "下列说法与漫画《过沟》的寓意最接近的一项是（    ）"
_T0 = datetime(2026, 9, 27, 2, 0, tzinfo=UTC)


async def _copy(
    seed: SeedFactory, tenant: Tenant, owner: User, *, minutes: int, **question: Any
) -> tuple[Document, Question]:
    document = await seed.document(
        tenant.id,
        status="complete",
        created_by=owner.id,
        name="2021答案.pdf",
        created_at=_T0 + timedelta(minutes=minutes),
    )
    section = await seed.section(document, label="数学部分")
    fields: dict[str, Any] = {
        "stem": _STEM,
        "status": "approved",
        "created_by": owner.id,
        "created_at": _T0 + timedelta(minutes=minutes),
    }
    fields.update(question)
    return document, await seed.question(document, section, "11", **fields)


async def _group_of(seed: SeedFactory, question: Question) -> QuestionMergeGroup | None:
    await seed.session.refresh(question)
    if question.merge_group_id is None:
        return None
    return await seed.session.get(QuestionMergeGroup, question.merge_group_id)


async def test_deleting_the_main_document_keeps_the_card_with_the_teachers_edits(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    first_doc, first = await _copy(seed, tenant, owner, minutes=0)
    second_doc, second = await _copy(seed, tenant, owner, minutes=5)
    third_doc, third = await _copy(seed, tenant, owner, minutes=9)
    for document in (first_doc, second_doc, third_doc):
        await enter_bank_for_document(seed.session, tenant_id=tenant.id, document=document)
    group = await _group_of(seed, first)
    assert group is not None
    assert group.main_question_id == first.id
    first.answer = "B（老师在题库里改过）"
    first.analysis = "寓意是做事前要三思"
    await seed.session.flush()

    # 数据库兜底：不先换主版本，删主版本所在的文档会被 RESTRICT 拒掉。
    nested = await seed.session.begin_nested()
    with pytest.raises(IntegrityError):
        await seed.session.execute(delete(Document).where(Document.id == first_doc.id))
    await nested.rollback()

    assert await leave_groups_for_document(seed.session, tenant_id=tenant.id, document_id=first_doc.id) == 1
    await seed.session.execute(delete(Document).where(Document.id == first_doc.id))
    await seed.session.flush()

    await seed.session.refresh(second)
    await seed.session.refresh(third)
    group = await seed.session.get(QuestionMergeGroup, second.merge_group_id)
    assert group is not None
    assert group.main_question_id == second.id  # 剩下两份里更早创建的接任
    assert second.answer == "B（老师在题库里改过）"
    assert second.analysis == "寓意是做事前要三思"
    assert third.merge_group_id == group.id

    # 再删接任者所在的文档：组里只剩一道，解散，那道拿到内容、回到单题。
    await leave_groups_for_document(seed.session, tenant_id=tenant.id, document_id=second_doc.id)
    await seed.session.execute(delete(Document).where(Document.id == second_doc.id))
    await seed.session.flush()
    await seed.session.refresh(third)
    assert third.merge_group_id is None
    assert third.answer == "B（老师在题库里改过）"
    groups = select(QuestionMergeGroup).where(QuestionMergeGroup.tenant_id == tenant.id)
    assert (await seed.session.execute(groups)).all() == []


async def test_backfill_merge_groups_existing_bank_questions_once(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    colleague = await seed.user()
    _, first = await _copy(seed, tenant, owner, minutes=0, answer="", answer_status="missing")
    _, second = await _copy(seed, tenant, owner, minutes=5)
    _, theirs = await _copy(seed, tenant, colleague, minutes=7)
    pending_doc = await seed.document(tenant.id, status="reviewing", created_by=owner.id)
    pending_section = await seed.section(pending_doc)
    not_in_bank = await seed.question(pending_doc, pending_section, "11", stem=_STEM, status="approved")

    result = await run_merge_backfill(seed.session, tenant_id=tenant.id)

    assert result.documents == 3
    assert result.outcomes["created"] == 1
    group = await _group_of(seed, first)
    assert group is not None
    assert group.main_question_id == second.id  # 有答案的那份当主版本
    assert (await _group_of(seed, second)) is not None
    assert await _group_of(seed, theirs) is None  # 另一位老师的题不合并
    assert await _group_of(seed, not_in_bank) is None  # 文档还没入库

    again = await run_merge_backfill(seed.session, tenant_id=tenant.id)
    assert again.outcomes["created"] == 0
    assert again.outcomes["already"] == 2
