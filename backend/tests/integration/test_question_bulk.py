"""``batchDeleteQuestions`` 在真实 PostgreSQL 上才能验证的两件事（docs/rebuild/11 Task 8，R8）：

- ``paper_items``/``assignment_items`` 对 ``questions`` 的 RESTRICT 外键真的生效——内存 SQLite
  不开外键（``tests/api/conftest.py`` 模块 docstring），这两条只能在这里打真库验证；
- 删除原题后，它的变式子题 ``parent_question_id`` 由 ``ON DELETE SET NULL`` 真的置空，但
  ``variation_kind`` 等其余三个字段仍在，``is_variation_question`` 依然判它是一道变式题
  （防套娃的领域不变量不能因为父链断了就失效）。

功能性的部分（整组展开、权限、孤儿标签清理、对象清理计数、``GET /documents`` 排除合成文档）已经在
``tests/api/test_question_bulk.py`` 用内存 SQLite 覆盖，这里不重复。
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from jianti_adapters.db.models import Assignment, AssignmentItem, Paper, PaperItem
from jianti_adapters.db.models.bank import Question
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.routers.questions import BatchDeleteQuestionsRequest, batch_delete_questions
from jianti_core.errors import QuestionReferencedError
from jianti_core.types import Role, TenantContext
from jianti_domains.bank.provenance import is_variation_question
from tests.integration._seed import SeedFactory


async def test_batch_delete_blocked_by_paper_item_reference(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    document = await seed.document(tenant.id, status="complete", created_by=owner.id)
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved", created_by=owner.id)

    paper = Paper(tenant_id=tenant.id, created_by=owner.id, title="测试试卷")
    seed.session.add(paper)
    await seed.session.flush()
    seed.session.add(
        PaperItem(
            tenant_id=tenant.id,
            paper_id=paper.id,
            question_id=question.id,
            position=0,
            section_id="objective",
        )
    )
    await seed.session.flush()

    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=owner.id)
    store = InMemoryStorage()
    payload = BatchDeleteQuestionsRequest(ids=[question.id])

    with pytest.raises(QuestionReferencedError):
        await batch_delete_questions(payload, ctx, seed.session, store)

    await seed.session.refresh(question)
    assert (await seed.session.get(Question, question.id)) is not None


async def test_batch_delete_blocked_by_assignment_item_reference(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    document = await seed.document(tenant.id, status="complete", created_by=owner.id)
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved", created_by=owner.id)

    paper = Paper(tenant_id=tenant.id, created_by=owner.id, title="测试试卷（作业用）")
    seed.session.add(paper)
    await seed.session.flush()
    assignment = Assignment(
        tenant_id=tenant.id,
        paper_id=paper.id,
        title="测试作业",
        assignment_code=f"code-{uuid4().hex[:8]}",
    )
    seed.session.add(assignment)
    await seed.session.flush()
    seed.session.add(
        AssignmentItem(
            tenant_id=tenant.id,
            assignment_id=assignment.id,
            question_id=question.id,
            position=0,
            max_score=5,
            snapshot={},
        )
    )
    await seed.session.flush()

    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=owner.id)
    store = InMemoryStorage()
    payload = BatchDeleteQuestionsRequest(ids=[question.id])

    with pytest.raises(QuestionReferencedError):
        await batch_delete_questions(payload, ctx, seed.session, store)

    await seed.session.refresh(question)
    assert (await seed.session.get(Question, question.id)) is not None


async def test_batch_delete_clears_variation_parent_link_but_keeps_provenance(
    seed: SeedFactory,
) -> None:
    """删掉原题：变式子题的 ``parent_question_id`` 由外键置空，但 ``variation_kind`` 仍在，

    ``is_variation_question`` 照样判它是一道变式题——防套娃的领域不变量不因父链断了而失效。
    """
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    document = await seed.document(tenant.id, status="complete", created_by=owner.id)
    section = await seed.section(document)
    parent = await seed.question(document, section, "1", status="approved", created_by=owner.id)
    child = await seed.question(
        document,
        section,
        "1-v1",
        status="approved",
        created_by=owner.id,
        parent_question_id=parent.id,
        variation_kind="easier:把数字换小了",
    )

    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=owner.id)
    store = InMemoryStorage()
    payload = BatchDeleteQuestionsRequest(ids=[parent.id])

    result = await batch_delete_questions(payload, ctx, seed.session, store)
    assert result.deleted == 1

    await seed.session.refresh(child)
    assert child.parent_question_id is None
    assert child.variation_kind == "easier:把数字换小了"
    assert is_variation_question(
        parent_question_id=child.parent_question_id,
        parent_external_id=child.parent_external_id,
        variation_kind=child.variation_kind,
        variation_review=child.variation_review,
    )


async def test_batch_delete_pdf_extracted_question_uses_document_uploader_as_owner(
    seed: SeedFactory,
) -> None:
    """final-fix Task 1（B-C1），真实 PostgreSQL 上再钉一次：识题管道的 ``persist_question``

    从不写 ``questions.created_by``——种一道形状与它一致的题（``created_by=None``，所属文档
    的上传者是当前教师），``batch_delete_questions`` 必须把它当成教师自己的题一并删掉。
    ``tests/api/test_question_bulk.py`` 已经用内存 SQLite 覆盖了同一条路径，这里额外用真实
    PG 走一遍完整的 JOIN + RESTRICT 外键删除顺序，确认没有方言差异。
    """
    tenant = await seed.tenant(kind="school")
    owner = await seed.user()
    document = await seed.document(tenant.id, status="complete", created_by=owner.id)
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved", created_by=None)

    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=owner.id)
    store = InMemoryStorage()
    payload = BatchDeleteQuestionsRequest(ids=[question.id])

    result = await batch_delete_questions(payload, ctx, seed.session, store)

    assert result.deleted == 1
    assert (await seed.session.get(Question, question.id)) is None
