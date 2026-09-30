"""``POST /documents/{id}/approve`` 与 ``POST /documents/{id}/delete``（10 阶段 Task 7）。

## 这两个端点的契约要点（docs/rebuild/10 §2.5、实施计划 §1.2）

- **approve 是硬门槛**：``review_ready()`` 不满足 → 409 ``review_not_ready``，``extra`` 里
  带**三个恒在**的键（``failureCode`` / ``missingPageNumbers`` / ``invalidNumbers``）。审核台的
  横幅要为每一档渲染不同的操作（"重新上传补齐" / "跳转修正"），少一个键就意味着前端要写
  "这个键这次有没有"的分支。``invalidNumbers`` 每一项旁边必须有 ``questionId``——那是"跳转修正"
  按钮唯一的落点（实施计划契约裁定 #7）。
- **approve 不动题目状态**：文档级的"完成入库"不是一次批量批准。这条要用**打真实数据库**的
  断言钉住（``questions.status`` 仍为 ``pending``），只断言响应体是证不出"没有副作用"的。
- **delete 两种模式只差"题目留不留"**：``with_questions`` 硬删，``source_only`` 清
  ``original_key`` + 写 ``source_removed_at``、题目一行不删。两种模式都要断言**库里的行**，
  不是只断言状态码。

## 为什么 RESTRICT 外键那一档不在这里

``paper_items`` / ``assignment_items`` / ``submission_scores`` 对 ``questions`` 的 ``RESTRICT``
以及 ``documents → questions`` 的 ``CASCADE`` 都由数据库执行，而这批测试跑的内存 SQLite
**没有开 ``PRAGMA foreign_keys``**（``tests/api/conftest.py`` 全程没有这条语句），所以两种
行为在这里都观察不到：级联不会发生、"被引用就不能删"也不会被拒。在 SQLite 上写"引用了就
409"会得到一个永远绿、永远不成立的测试（就算把 RESTRICT 改回 CASCADE 也是绿的），
所以那一档落在 ``tests/integration/test_delete_restrict.py``，打真实 PostgreSQL——
``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.6 也是这么分工的。

本文件因此只断言"行在不在"这一层在 SQLite 上成立的部分，并在 ``with_questions`` 的用例里
显式记下这条局限。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import NamedTuple
from uuid import UUID, uuid4

from httpx import AsyncClient, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    DocumentStatus,
    ExtractionRunStatus,
    MembershipRole,
    MembershipStatus,
    QuestionStatus,
    QuestionType,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection, ExtractionRun, Page
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import storage
from jianti_api.main import app
from jianti_api.routers import documents as documents_router
from jianti_core.types import Role, TenantContext
from jianti_domains.ingestion.integrity import SectionIntegrity
from jianti_domains.storage_keys import Bucket
from jianti_domains.storage_keys import original_key as original_key_for
from tests.api.conftest import MintTokenFn, SeededTeacher, seeded_uploader_id

_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class _Seeded(NamedTuple):
    document: Document
    section: DocumentSection
    questions: list[Question]
    original_key: str


async def _seed_document(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    tenant_id: UUID,
    page_count: int = 1,
    stored_pages: Sequence[int] | None = None,
    complete_pages: Sequence[int] | None = None,
    numbers: Sequence[str] = ("1",),
    status: DocumentStatus = DocumentStatus.REVIEWING,
    question_status: QuestionStatus = QuestionStatus.PENDING,
) -> _Seeded:
    """一份可调的就绪度夹具：页码事实（``pages`` 行 vs. 跑完的 ``extraction_runs``）与题号

    各自可独立指定——缺页、超范围页、未完成页、非法题号、零题目这五档才能各自构造出来。
    ``stored_pages`` / ``complete_pages`` 省略时是"整卷都渲染好、都识别完"，也就是就绪。

    题号非法与否**不影响题目行会不会被写**：``numbers=("1", "5-1")`` 会为两个题号各建一行，
    这正是真实情况（非法题号也是从识别结果里落库的，只是不该放行入库而已），也是
    "非法题号旁边带得出 questionId"这条断言能成立的前提。

    文档与分节的 id 显式先生成再交给 ORM：``UUIDPrimaryKey`` 是 Python 侧默认值，这样写与
    "flush 之后才拿到 id"等价，但少一次往返，也让 ``original_key`` 构造器（需要文档 id）
    不必拆成两步。
    """
    document_id = uuid4()
    section_id = uuid4()
    document = Document(
        id=document_id,
        tenant_id=tenant_id,
        name="待入库试卷",
        mime_type="application/pdf",
        page_count=page_count,
        status=status,
        original_key=original_key_for(document_id),
    )
    section = DocumentSection(
        id=section_id, tenant_id=tenant_id, document_id=document_id, ordinal=1, label="第一节"
    )
    questions = [
        Question(
            tenant_id=tenant_id,
            document_id=document_id,
            section_id=section_id,
            number=number,
            type=QuestionType.SINGLE,
            stem=f"第 {number} 题",
            page_number=1,
            bbox=_BBOX,
            status=question_status,
        )
        for number in numbers
    ]
    page_numbers = list(range(1, page_count + 1)) if stored_pages is None else list(stored_pages)
    completed = page_numbers if complete_pages is None else list(complete_pages)

    async with session_factory() as session:
        document.created_by = await seeded_uploader_id(session)  # 终审 C1：原卷只对上传者可见
        session.add_all([document, section])
        await session.flush()
        session.add_all(questions)
        session.add_all(
            Page(
                tenant_id=tenant_id,
                document_id=document_id,
                page_number=page_number,
                storage_key=f"documents/{document_id}/pages/{page_number:04d}-{'a' * 64}.png",
                width=800,
                height=600,
            )
            for page_number in page_numbers
        )
        session.add_all(
            ExtractionRun(
                tenant_id=tenant_id,
                document_id=document_id,
                page_number=page_number,
                provider="openai",
                model="gpt-vision-test",
                status=ExtractionRunStatus.COMPLETE,
            )
            for page_number in completed
        )
        await session.commit()

    return _Seeded(
        document=document,
        section=section,
        questions=questions,
        original_key=original_key_for(document_id),
    )


async def _document_row(
    session_factory: async_sessionmaker[AsyncSession], document_id: UUID
) -> Document | None:
    async with session_factory() as session:
        return await session.get(Document, document_id)


async def _question_statuses(
    session_factory: async_sessionmaker[AsyncSession], document_id: UUID
) -> dict[str, QuestionStatus]:
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(Question.number, Question.status).where(
                    Question.document_id == document_id
                )
            )
        ).all()
        return {number: question_status for number, question_status in rows}


async def _ensure_outsider(
    session_factory: async_sessionmaker[AsyncSession], *, tenant_id: UUID, casdoor_id: str
) -> None:
    """在另一个租户里放一位教师——跨租户验收要的正是"这个 id 确实存在，只是不归你"。"""
    async with session_factory() as session:
        user = User(
            casdoor_id=casdoor_id,
            email="outsider@example.com",
            display_name="他校教师",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=tenant_id,
                user_id=user.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()


async def _approve(client: AsyncClient, token: str, document_id: UUID) -> Response:
    return await client.post(f"/documents/{document_id}/approve", headers=_auth_headers(token))


# ── approve：就绪门槛 ────────────────────────────────────────────────


async def test_approve_blocked_by_missing_pages_reports_the_exact_page_numbers(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """缺第 3、7 页 → 409，``extra.missingPageNumbers == [3, 7]``，另外两个键在且为空。

    页数是 7、存储了 1/2/4/5/6——缺号只有在 ``expected_maximum=page_count`` 时才是"3 和 7"
    （靠"取已有页码最大值"会算成什么都没有），所以这条断言同时钉住了
    ``missing_positive_numbers(stored, page_count)`` 的参数用法。
    """
    seeded = await _seed_document(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        page_count=7,
        stored_pages=[1, 2, 4, 5, 6],
        numbers=("1", "2"),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _approve(client, token, seeded.document.id)
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "review_not_ready"
    assert body["extra"] == {
        "failureCode": "missing_pages",
        "missingPageNumbers": [3, 7],
        "invalidNumbers": [],
        # 10e §2.3：恒在的第四个键，没有待绑定图片时是空数组。
        "pendingImageIds": [],
    }
    # 文案必须点名缺的是哪几页（docs/rebuild/06 §1.3 的实例、验收清单"提示具体缺哪几页"）。
    assert "缺少第 3、7 页" in body["detail"]

    document = await _document_row(session_factory, seeded.document.id)
    assert document is not None and document.status == DocumentStatus.REVIEWING, (
        "被挡下的入库请求不能顺手把文档改成 complete"
    )


async def test_approve_blocked_by_invalid_number_carries_the_question_id(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """题号 ``"5-1"`` 非法 → 409，``extra.invalidNumbers[0]`` 带**非空** ``questionId``。

    没有 ``questionId`` 审核台的"跳转修正"按钮就没有落点（实施计划契约裁定 #7），所以这里
    同时断言它等于那道题的**真实 id**——不是随便一个 UUID，也不是 null。
    """
    seeded = await _seed_document(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        numbers=("1", "5-1"),
    )
    offender = next(question for question in seeded.questions if question.number == "5-1")
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _approve(client, token, seeded.document.id)
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "review_not_ready"
    assert body["extra"]["failureCode"] == "invalid_question_numbers"
    assert body["extra"]["missingPageNumbers"] == []
    assert body["extra"]["invalidNumbers"] == [
        {
            "number": "5-1",
            "questionId": str(offender.id),
            "sectionId": str(seeded.section.id),
        }
    ]
    assert "5-1" in body["detail"]


async def test_approve_blocked_by_zero_questions_falls_back_to_the_default_detail(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """一题都没有 → ``failureCode=no_questions``，且 ``detail`` 落回稳定文案。

    这一档没有任何"编号"可以点名，``_not_ready_detail()`` 必须退到
    ``ReviewNotReadyError.default_message``，而不是拼出一句"缺少第  页"。
    """
    seeded = await _seed_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, numbers=()
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _approve(client, token, seeded.document.id)
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["extra"] == {
        "failureCode": "no_questions",
        "missingPageNumbers": [],
        "invalidNumbers": [],
        "pendingImageIds": [],
    }
    assert body["detail"] == "原卷尚未满足入库条件"
    assert body["title"] == "原卷尚未满足入库条件"


async def test_resolve_invalid_numbers_is_null_tolerant_and_skips_non_question_sections(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
) -> None:
    """解析器对"库里查不到这一行"给出 ``questionId: null``，且跳过非题目节。

    端到端**走不到**这个 ``null`` 分支：``invalid_numbers`` 本身就是从 ``questions`` 行里
    切出来的，同一次请求里必然查得到。但"输入不是自己刚刚读出来的那批行"是这个函数的正常
    调用形状（两批事实之间隔着一次请求），所以直接构造 ``SectionIntegrity`` 把它钉住——
    顺带钉住"同一批里既有查得到的也有查不到的"这种混合输入不会串位。

    非题目节（如"考情汇总"）的 ``invalid_numbers`` 不参与判定（``is_question_section``
    过滤），这里用一条注入了非法题号的非题目节证明它确实没进输出。
    """
    seeded = await _seed_document(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        numbers=("1", "5-1"),
    )
    known = next(question for question in seeded.questions if question.number == "5-1")
    ctx = TenantContext(tenant_id=seeded_teacher.home_tenant.id, role=Role.TEACHER, user_id=None)
    integrities = [
        SectionIntegrity(
            section_id=seeded.section.id,
            ordinal=1,
            label="第一节",
            is_question_section=True,
            numbers=(1,),
            invalid_numbers=("7-7", "5-1"),
        ),
        SectionIntegrity(
            section_id=uuid4(),
            ordinal=2,
            label="考情汇总",
            is_question_section=False,
            invalid_numbers=("甲",),
        ),
    ]

    async with session_factory() as session:
        resolved = await documents_router._resolve_invalid_question_numbers(
            session, ctx, seeded.document.id, integrities
        )

    assert resolved == [
        {"number": "7-7", "questionId": None, "sectionId": seeded.section.id},
        {"number": "5-1", "questionId": known.id, "sectionId": seeded.section.id},
    ]


async def test_approve_succeeds_sets_complete_and_leaves_question_statuses_alone(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """就绪 → 200 且 ``status=complete``；**题目状态一律不动**（全部仍是 ``pending``）。

    题目的 ``approved`` 由审核台上的逐题操作决定，文档级的入库不是一次批量批准——所以
    "没有副作用"这条必须打在库里。只断言响应体会漏掉"顺手把题目全批了"这种最危险的实现。
    """
    seeded = await _seed_document(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        numbers=("1", "2", "3"),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _approve(client, token, seeded.document.id)
    assert response.status_code == 200, response.text
    assert response.json() == {"documentId": str(seeded.document.id), "status": "complete"}

    document = await _document_row(session_factory, seeded.document.id)
    assert document is not None and document.status == DocumentStatus.COMPLETE
    assert await _question_statuses(session_factory, seeded.document.id) == {
        "1": QuestionStatus.PENDING,
        "2": QuestionStatus.PENDING,
        "3": QuestionStatus.PENDING,
    }


async def test_approve_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """另一租户的教师拿到租户 A 的文档 id → 404（不是 403，不泄露资源是否存在）。"""
    seeded = await _seed_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, numbers=("1",)
    )
    await _ensure_outsider(
        session_factory,
        tenant_id=seeded_teacher.other_tenant.id,
        casdoor_id="u-teacher-outsider-approve",
    )
    token = mint_token(sub="u-teacher-outsider-approve")

    response = await _approve(client, token, seeded.document.id)
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"

    document = await _document_row(session_factory, seeded.document.id)
    assert document is not None and document.status == DocumentStatus.REVIEWING


# ── delete：两种模式 ────────────────────────────────────────────────


async def test_delete_with_questions_removes_the_document_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``with_questions`` → 200 且文档行确实没了。

    **这里能断言的只有这一层**：SQLite 的 ``PRAGMA foreign_keys`` 默认关闭（本套件没有打开
    它），所以 ``documents → questions/pages`` 的级联在这个进程里不会发生——断言"题目行也没了"
    会是一条永远绿的假测试。真正的级联与 RESTRICT 拒删由
    ``tests/integration/test_delete_restrict.py`` 打真实 PostgreSQL 覆盖。
    """
    seeded = await _seed_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, numbers=("1",)
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        f"/documents/{seeded.document.id}/delete",
        headers=_auth_headers(token),
        json={"mode": "with_questions"},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "deleted": True,
        "mode": "with_questions",
        "questionsRetained": False,
        "fileDeleteFailures": 0,
    }
    assert await _document_row(session_factory, seeded.document.id) is None


async def test_delete_source_only_clears_the_original_key_and_keeps_the_questions(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    """``source_only`` → 文档行还在（``original_key`` 空、``source_removed_at`` 有值），

    题目与页面一行不删，原卷对象从存储里消失了。

    断"对象真的被删掉"是这条用例的重点：``fileDeleteFailures == 0`` 只说明没有失败，
    一个"什么都不删"的实现同样会给 0。所以先把对象放进内存存储，再断言它没了。
    ``source_removed_at`` 也必须打上——``files_acl`` 的"来源已移除，不能继续上传"那条 409
    判定的输入就是它。
    """
    seeded = await _seed_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, numbers=("1",)
    )
    await memory_storage.put_bytes(
        seeded.original_key,
        b"%PDF-1.7 fake",
        bucket=Bucket.DOCUMENTS,
        content_type="application/pdf",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        f"/documents/{seeded.document.id}/delete",
        headers=_auth_headers(token),
        json={"mode": "source_only"},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "deleted": True,
        "mode": "source_only",
        "questionsRetained": True,
        "fileDeleteFailures": 0,
    }

    document = await _document_row(session_factory, seeded.document.id)
    assert document is not None, "source_only 不该删掉文档行"
    assert document.original_key is None
    assert document.source_removed_at is not None
    assert document.status == DocumentStatus.REVIEWING
    assert await _question_statuses(session_factory, seeded.document.id) == {
        "1": QuestionStatus.PENDING
    }
    assert await memory_storage.stat(seeded.original_key, bucket=Bucket.DOCUMENTS) is None


async def test_delete_never_fails_because_storage_did(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """存储层整个炸掉（MinIO 不可达）时删除请求**照样成功**，失败个数进 ``fileDeleteFailures``。

    存储删除在这里是显式非事务性、尽力而为的（GC mark-sweep 才是正式清理路径）：行已经删了，
    为此回一个 500 只会让教师重试一次注定也删不掉的请求。个数按"打算删几个 key"算——
    原卷 1 个 + 页面 1 个 = 2，这也是对一个"计数写错成 0/1"的实现的拦截。
    """
    seeded = await _seed_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, numbers=("1",)
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    app.dependency_overrides[storage] = _BrokenStorage
    try:
        response = await client.post(
            f"/documents/{seeded.document.id}/delete",
            headers=_auth_headers(token),
            json={"mode": "with_questions"},
        )
    finally:
        app.dependency_overrides.pop(storage, None)

    assert response.status_code == 200, response.text
    assert response.json()["fileDeleteFailures"] == 2
    assert await _document_row(session_factory, seeded.document.id) is None


async def test_delete_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """跨租户 → 404，**而且一行都不能少**（两个模式都试一遍，SQL 层面的租户谓词要真的在）。"""
    seeded = await _seed_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, numbers=("1",)
    )
    await _ensure_outsider(
        session_factory,
        tenant_id=seeded_teacher.other_tenant.id,
        casdoor_id="u-teacher-outsider-delete",
    )
    token = mint_token(sub="u-teacher-outsider-delete")

    for mode in ("with_questions", "source_only"):
        response = await client.post(
            f"/documents/{seeded.document.id}/delete",
            headers=_auth_headers(token),
            json={"mode": mode},
        )
        assert response.status_code == 404, response.text
        assert response.json()["code"] == "not_found"

    document = await _document_row(session_factory, seeded.document.id)
    assert document is not None
    assert document.original_key == seeded.original_key
    assert document.source_removed_at is None
    assert await _question_statuses(session_factory, seeded.document.id) == {
        "1": QuestionStatus.PENDING
    }


class _BrokenStorage(InMemoryStorage):
    """``delete_many`` 抛异常的存储替身——模拟 MinIO 不可达/权限不对这类真实故障。"""

    async def delete_many(self, keys: Sequence[str], *, bucket: Bucket) -> Sequence[str]:
        raise RuntimeError("storage is down")
