"""试卷在真实 PostgreSQL 上才能验证的外键行为（docs/plan/12 Task 2，R3/R10）。

``tests/api`` 的内存 SQLite 不开外键：``assignments.paper_id`` 的 RESTRICT、
``paper_items.paper_id`` 的 CASCADE、``paper_items.question_id`` 的 RESTRICT、
``uq_paper_items_paper_id_position`` 都只在这里生效。直接 await 服务函数
（``jianti_adapters.papers.repository``），不搭 ASGI——鉴权与响应形状由
``tests/api/test_papers_crud.py`` 覆盖。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import uuid4

import pytest
from sqlalchemy import ColumnElement, func, insert, select

from jianti_adapters.db.models import Assignment, Paper, PaperItem, Question
from jianti_adapters.papers import repository
from jianti_adapters.papers.repository import copy_paper, delete_paper, load_paper, write_items
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.routers.questions import BatchDeleteQuestionsRequest, batch_delete_questions
from jianti_core.errors import PaperAssignedError, QuestionReferencedError
from jianti_core.types import Role, TenantContext
from jianti_domains.papers.items import ItemSpec
from tests.integration._helpers import assert_violates
from tests.integration._seed import SeedFactory


async def _paper_with_items(seed: SeedFactory, count: int = 2) -> tuple[Paper, list[Question]]:
    tenant = await seed.tenant(kind="school")
    document = await seed.document(tenant.id, status="complete")
    section = await seed.section(document)
    questions = [
        # school：这些用例的调用方没有用户身份（user_id=None），private 题对谁都不可见（A5b）。
        await seed.question(document, section, str(n), status="approved", visibility="school")
        for n in range(1, count + 1)
    ]
    paper = await seed.paper(tenant, title="集成测试卷")
    await write_items(
        seed.session,
        tenant_id=tenant.id,
        paper_id=paper.id,
        items=[ItemSpec(question.id, "objective", Decimal("2.5")) for question in questions],
    )
    return paper, questions


async def _assign(seed: SeedFactory, paper: Paper) -> None:
    seed.session.add(
        Assignment(
            tenant_id=paper.tenant_id,
            paper_id=paper.id,
            title="作业",
            assignment_code=f"code-{uuid4().hex[:8]}",
        )
    )
    await seed.session.flush()


async def _count(
    seed: SeedFactory, model: type[Paper] | type[PaperItem] | type[Question], *where: ColumnElement[bool]
) -> int:
    return int(
        (await seed.session.execute(select(func.count()).select_from(model).where(*where))).scalar_one()
    )


async def test_delete_assigned_paper_is_rejected_and_paper_remains(seed: SeedFactory) -> None:
    paper, _ = await _paper_with_items(seed)
    await _assign(seed, paper)

    with pytest.raises(PaperAssignedError):
        await delete_paper(seed.session, tenant_id=paper.tenant_id, paper_id=paper.id)

    assert await _count(seed, Paper, Paper.id == paper.id) == 1
    assert await _count(seed, PaperItem, PaperItem.paper_id == paper.id) == 2


async def test_restrict_race_is_translated_and_session_stays_usable(
    seed: SeedFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """计数预检之后才被布置（并发窗口）：``assignments.paper_id`` 的 RESTRICT 兜底，``IntegrityError`` 翻译成
    同一个 ``PaperAssignedError``，SAVEPOINT 回滚后 session 仍可继续查询。"""
    paper, _ = await _paper_with_items(seed)
    await _assign(seed, paper)

    async def _no_assignments(*_args: object, **_kwargs: object) -> int:
        return 0

    monkeypatch.setattr(repository, "_assignment_count", _no_assignments)
    with pytest.raises(PaperAssignedError):
        await delete_paper(seed.session, tenant_id=paper.tenant_id, paper_id=paper.id)

    assert await _count(seed, Paper, Paper.id == paper.id) == 1


async def test_deleting_question_on_a_paper_is_question_referenced(seed: SeedFactory) -> None:
    paper, questions = await _paper_with_items(seed, count=1)
    ctx = TenantContext(tenant_id=paper.tenant_id, role=Role.TEACHER, user_id=None)

    with pytest.raises(QuestionReferencedError):
        await batch_delete_questions(
            BatchDeleteQuestionsRequest(ids=[questions[0].id]), ctx, seed.session, InMemoryStorage()
        )

    assert await _count(seed, Question, Question.id == questions[0].id) == 1


async def test_deleting_paper_cascades_items_and_keeps_questions(seed: SeedFactory) -> None:
    paper, questions = await _paper_with_items(seed)

    await delete_paper(seed.session, tenant_id=paper.tenant_id, paper_id=paper.id)

    assert await _count(seed, Paper, Paper.id == paper.id) == 0
    assert await _count(seed, PaperItem, PaperItem.paper_id == paper.id) == 0
    assert await _count(seed, Question, Question.id.in_([q.id for q in questions])) == 2


async def test_duplicate_position_violates_unique(seed: SeedFactory) -> None:
    paper, _ = await _paper_with_items(seed)
    document = await seed.document(paper.tenant_id, status="complete")
    section = await seed.section(document)
    extra = await seed.question(document, section, "9", status="approved")

    await assert_violates(
        seed.session,
        insert(PaperItem).values(
            tenant_id=paper.tenant_id,
            paper_id=paper.id,
            question_id=extra.id,
            position=0,
            section_id="objective",
            score=Decimal(1),
        ),
        constraint="uq_paper_items_paper_id_position",
    )


async def test_write_items_replaces_and_copy_duplicates_in_postgres(seed: SeedFactory) -> None:
    """整表替换在真库上不撞位置唯一 / 主键（先删后插）；复制出的条目与原卷逐项相同。"""
    paper, (q1, q2) = await _paper_with_items(seed)
    await write_items(
        seed.session,
        tenant_id=paper.tenant_id,
        paper_id=paper.id,
        items=[ItemSpec(q2.id, "subjective", Decimal(10)), ItemSpec(q1.id, "objective", Decimal("0.5"))],
    )
    record = await load_paper(seed.session, tenant_id=paper.tenant_id, paper_id=paper.id)
    assert [(i.question_id, i.position, i.section_id, i.score) for i in record.items] == [
        (q2.id, 0, "subjective", Decimal("10.00")),
        (q1.id, 1, "objective", Decimal("0.50")),
    ]

    copied = await copy_paper(seed.session, tenant_id=paper.tenant_id, user_id=None, paper_id=paper.id)
    copy_record = await load_paper(seed.session, tenant_id=paper.tenant_id, paper_id=copied.id)
    assert copied.title == "集成测试卷（副本）"
    assert [(i.question_id, i.position, i.section_id, i.score) for i in copy_record.items] == [
        (i.question_id, i.position, i.section_id, i.score) for i in record.items
    ]
