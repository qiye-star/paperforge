"""10f §4.3：删掉主版本所在的文档（真实 PostgreSQL 的级联与 RESTRICT）与 ``jianti-admin backfill-merge``。

内存 SQLite 的 api 测试没开外键，这两件事只能在这里验：
``question_merge_groups.main_question_id → questions`` 是 RESTRICT——不先换主版本，删文档会被数据库拒掉；
先 ``leave_groups_for_document`` 再删，接任的那份拿到老师在题库里看到（改过）的内容。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import String, delete, func, select, update
from sqlalchemy.exc import IntegrityError

from jianti_adapters.admin.backfill_merge import rebuild_merge_groups, run_merge_backfill
from jianti_adapters.bank.question_groups import enter_bank_for_document, leave_groups_for_document, set_main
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


async def test_rebuild_regroups_with_current_rules_and_keeps_teacher_decisions(seed: SeedFactory) -> None:
    """指纹版本升级后 ``backfill-merge --rebuild``：旧指纹对不上新导入的题，重建后按当前规则合并；

    教师指定的主版本恢复并固定，拆开过的题照旧不参与。
    """
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    stem_12 = "根据短文内容，作者写这篇文章的主要目的是（    ）"
    stem_13 = "下面哪一项最能概括第三段的意思？请选出正确的一项"

    async def paper(minutes: int, name: str) -> tuple[Document, Any]:
        document = await seed.document(
            tenant.id,
            status="complete",
            created_by=owner.id,
            name=name,
            created_at=_T0 + timedelta(minutes=minutes),
        )
        return document, await seed.section(document, label="英语部分")

    async def add(document: Document, section: Any, number: str, minutes: int, **extra: Any) -> Question:
        created = _T0 + timedelta(minutes=minutes)
        fields = {"status": "approved", "created_by": owner.id, "created_at": created, **extra}
        return await seed.question(document, section, number, **fields)

    answers_doc, answers_section = await paper(5, "2021答案.pdf")
    b11 = await add(answers_doc, answers_section, "11", 5, stem=_STEM, type="multiple", answer="AC")
    b12 = await add(answers_doc, answers_section, "12", 5, stem=stem_12)
    b13 = await add(answers_doc, answers_section, "13", 5, stem=stem_13, merge_opt_out=True)
    copy_doc, copy_section = await paper(9, "2021答案(另存).pdf")
    c11 = await add(copy_doc, copy_section, "11", 9, stem=_STEM, type="multiple", answer="AC")
    c12 = await add(copy_doc, copy_section, "12", 9, stem=stem_12)
    for document in (answers_doc, copy_doc):
        await enter_bank_for_document(seed.session, tenant_id=tenant.id, document=document)
    await set_main(seed.session, tenant_id=tenant.id, question=c12)

    # 模拟「旧版本算的指纹」：已存的指纹全部换成对不上新规则的值。
    await seed.session.execute(
        update(Question).where(Question.tenant_id == tenant.id, Question.fingerprint.is_not(None)).values(
            fingerprint=func.concat(func.md5(func.cast(Question.id, String)), "0" * 32)
        )
    )
    await seed.session.execute(
        update(QuestionMergeGroup)
        .where(QuestionMergeGroup.tenant_id == tenant.id)
        .values(fingerprint=func.concat(func.md5(func.cast(QuestionMergeGroup.id, String)), "0" * 32))
    )
    # 纯试卷（没有答案、判成单选）这时再入库：对不上旧指纹，只能各自成卡。
    paper_doc, paper_section = await paper(0, "2021试卷.pdf")
    a11 = await add(paper_doc, paper_section, "11", 0, stem=_STEM, answer="", answer_status="missing")
    a13 = await add(paper_doc, paper_section, "13", 0, stem=stem_13, answer="", answer_status="missing")
    await enter_bank_for_document(seed.session, tenant_id=tenant.id, document=paper_doc)
    assert await _group_of(seed, a11) is None

    result = await rebuild_merge_groups(seed.session, tenant_id=tenant.id)

    assert (result.dissolved_groups, result.pinned_before, result.pinned_restored) == (2, 1, 1)
    eleven = await _group_of(seed, a11)
    assert eleven is not None
    assert eleven.main_question_id == b11.id  # 有答案的那份当主版本
    for question in (b11, c11):
        assert (await _group_of(seed, question)) is not None
        assert question.merge_group_id == eleven.id
    twelve = await _group_of(seed, b12)
    assert twelve is not None
    assert (twelve.main_question_id, twelve.main_pinned) == (c12.id, True)  # 教师指定的主版本恢复
    assert await _group_of(seed, b13) is None  # 拆开过的照旧不参与
    assert await _group_of(seed, a13) is None
