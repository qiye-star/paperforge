"""``POST /documents/{id}/delete`` 的 CASCADE / RESTRICT 行为——只能在真实 PostgreSQL 上测。

## 为什么这组测试在 tests/integration，而不是 tests/api

``tests/api`` 的内存 SQLite **没有开 ``PRAGMA foreign_keys``**（见那份 conftest 的说明），
所以 ``test_document_approve_delete.py`` 里"整份文档被删掉"的断言其实只证明了
``session.delete(document)`` 发出了那条 DELETE——子表一行都没动过。本文件用真库钉死两件
SQLite 下看不见的事，两件都直接决定这个端点在生产上是不是坏的：

1. **``with_questions`` 的级联真的会删掉题目、分节、页面，且不会被误伤。**
   ``questions`` 有两条外键：``document_id`` 是 CASCADE，``section_id`` 是 RESTRICT
   （``docs/rebuild/04`` §4.4）。删一份文档时 PostgreSQL 同时触发
   ``document_sections.document_id`` 与 ``questions.document_id`` 两条级联——
   **谁先跑是数据库内部的 RI 触发器顺序**。若分节的级联先跑，删分节时就会撞上指向它的
   题目的 RESTRICT，于是"删一份没有任何引用的卷子"也会被数据库拒掉，端点把它翻译成
   409，教师每次删卷子都失败。这条路径 api 套件永远看不到，只有真库能证伪
   （``test_delete_with_questions_cascades_in_the_real_database``）。
2. **``paper_items → questions`` 的 RESTRICT 真的会让 ``with_questions`` 撞上
   ``IntegrityError``，端点翻译成类型化的 409 且不留半删状态。**
   ``test_delete_with_questions_is_a_typed_409_when_a_paper_references_a_question``
   同时断言"四张表一行不少"——这才是"回滚到 SAVEPOINT 之后再抛"的真正证据，
   只断言异常类型的话，一个"删了一半才报错"的实现也会绿。

``assignment_items`` / ``submission_scores`` 对 ``questions`` 同样是 RESTRICT，但走的是
端点里**同一个** ``except IntegrityError``，再种一遍作业/提交的脚手架不会多证明一行代码。

## 为什么直接 await 端点函数，而不是打 ASGI

鉴权、422、响应体形状已经由 ``tests/api/test_document_approve_delete.py`` 的 HTTP 路径
覆盖。这里要的是**同一个处理器 + 真库 + 真 FK**：直接 await 比再搭一套 ASGI + 认证脚手架
便宜得多，也让"哪一行被删了"离断言更近。precedent：
``tests/integration/test_document_dedup_race.py`` 直接 await ``create_document``。
"""

from __future__ import annotations

from typing import Any, Literal
from uuid import UUID

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models import (
    Document,
    DocumentSection,
    Page,
    Paper,
    PaperItem,
    Question,
    Tenant,
)
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.routers import documents as documents_router
from jianti_api.routers.documents import DeleteDocumentRequest, DeleteDocumentResult
from jianti_core.errors import DocumentHasReferencedQuestionsError
from jianti_core.types import Role, TenantContext
from tests.integration._seed import SeedFactory


def _ctx(tenant: Tenant, user_id: UUID) -> TenantContext:
    return TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=user_id)


async def _scalar_count(session: AsyncSession, statement: Any) -> int:
    """直接问数据库要行数，**不读 ORM 身份映射**。

    这在这个文件里是必需的：documents 对象正被 ``session.delete()`` 标记过、又因为
    SAVEPOINT 回滚被还原，从 session 里读它的状态只会读到 SQLAlchemy 那次快照恢复的结果，
    而不是"数据库里还剩几行"。``select(func.count())`` 每次都真的发一条 SQL。
    """
    return int((await session.execute(statement)).scalar_one())


async def _row_counts(session: AsyncSession, document_id: UUID) -> dict[str, int]:
    """这份原卷在四张会被级联波及的表里的行数。"""
    return {
        "documents": await _scalar_count(
            session, select(func.count()).select_from(Document).where(Document.id == document_id)
        ),
        "sections": await _scalar_count(
            session,
            select(func.count())
            .select_from(DocumentSection)
            .where(DocumentSection.document_id == document_id),
        ),
        "questions": await _scalar_count(
            session, select(func.count()).select_from(Question).where(Question.document_id == document_id)
        ),
        "pages": await _scalar_count(
            session, select(func.count()).select_from(Page).where(Page.document_id == document_id)
        ),
    }


async def _delete(
    seed: SeedFactory, document_id: UUID, tenant: Tenant, mode: Literal["with_questions", "source_only"]
) -> DeleteDocumentResult:
    # 终审 C1：原卷只对上传者可见——以上传者身份删。
    uploader = await seed.user()
    document = await seed.session.get(Document, document_id)
    assert document is not None
    document.created_by = uploader.id
    await seed.session.flush()
    return await documents_router.delete_document(
        document_id=document_id,
        payload=DeleteDocumentRequest(mode=mode),
        ctx=_ctx(tenant, uploader.id),
        session=seed.session,
        store=InMemoryStorage(),
    )


async def test_delete_with_questions_cascades_in_the_real_database(seed: SeedFactory) -> None:
    """没有任何引用的原卷 → 四张表的行**真的**被数据库级联删掉，端点返回成功。

    没有这条测试，上面第 1 条风险就完全暴露着：一个被 ``questions.section_id`` 的 RESTRICT
    误伤的 ``with_questions`` 实现会在这里抛 ``DocumentHasReferencedQuestionsError``，
    而在 api 套件里照样全绿。
    """
    bundle = await seed.bundle()
    await seed.question(bundle.document, bundle.section, "1")
    assert await _row_counts(seed.session, bundle.document.id) == {
        "documents": 1,
        "sections": 1,
        "questions": 1,
        "pages": 1,
    }

    result = await _delete(seed, bundle.document.id, bundle.tenant, "with_questions")

    assert result.deleted is True
    assert result.mode == "with_questions"
    assert result.questions_retained is False
    assert await _row_counts(seed.session, bundle.document.id) == {
        "documents": 0,
        "sections": 0,
        "questions": 0,
        "pages": 0,
    }


async def test_delete_with_questions_is_a_typed_409_when_a_paper_references_a_question(
    seed: SeedFactory,
) -> None:
    """``paper_items.question_id`` 是 RESTRICT → 类型化 409，且**一行都没被删掉**。

    同时钉住"不是裸的 ``IntegrityError`` 漏出去"：``pytest.raises`` 只接住
    ``DocumentHasReferencedQuestionsError``，漏一个原始 ``IntegrityError`` 这条测试就红。
    """
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    paper = Paper(tenant_id=bundle.tenant.id, title="引用了这道题的试卷")
    seed.session.add(paper)
    await seed.session.flush()
    seed.session.add(
        PaperItem(
            tenant_id=bundle.tenant.id,
            paper_id=paper.id,
            question_id=question.id,
            position=1,
            score=5,
            section_id="objective",
        )
    )
    await seed.session.flush()

    before = await _row_counts(seed.session, bundle.document.id)
    assert before == {"documents": 1, "sections": 1, "questions": 1, "pages": 1}

    with pytest.raises(DocumentHasReferencedQuestionsError) as excinfo:
        await _delete(seed, bundle.document.id, bundle.tenant, "with_questions")

    assert excinfo.value.status == 409
    assert excinfo.value.code == "document_has_referenced_questions"

    # 没有半删状态：SAVEPOINT 回滚之后四张表一行不少（用真 SQL 数，不看身份映射）。
    assert await _row_counts(seed.session, bundle.document.id) == before
    # 引用它的那一行也还在——"回滚干净"包括这张表。
    assert (
        await _scalar_count(
            seed.session,
            select(func.count()).select_from(PaperItem).where(PaperItem.question_id == question.id),
        )
        == 1
    )
    # 回滚之后 session 依然可用（上一条断言已经证明了这一点，这里明确钉住这条性质：
    # 若实现改成"捕获异常但不回滚 SAVEPOINT"，上面的 SELECT 会死于 InFailedSqlTransaction）。
    assert (
        await _scalar_count(
            seed.session, select(func.count()).select_from(Paper).where(Paper.id == paper.id)
        )
        == 1
    )
