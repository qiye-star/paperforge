"""``POST /questions/batch-move`` / ``POST /questions/batch-delete``（docs/rebuild/11 Task 8）：

批量移动、批量删除，两条都先把选中的 id 展开成整组（R19：卡片＝主版本，操作作用于全部来源题）。
``GET /documents`` 排除合成变式文档（R14）也在这里测——它与批量删除共用同一批种子数据的形状
（一份「正常」文档 + 一份 ``mime_type = GENERATED_DOCUMENT_MIME`` 的合成文档）。

真正的 RESTRICT 拒删（``paper_items``/``assignment_items`` 对 ``questions`` 是数据库外键）与
「删除原题后变式子题 ``parent_question_id`` 置空但仍可识别为变式」只能在
``tests/integration/test_question_bulk.py`` 打真实 PostgreSQL 验证——内存 SQLite 不开外键
（``tests/api/conftest.py`` 模块 docstring）。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.bank.question_groups import enter_bank_for_document
from jianti_adapters.db.enums import (
    AnswerStatus,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
)
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionFolder,
    QuestionMergeGroup,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME
from jianti_domains.storage_keys import crop_key
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


#: ``_seed_question`` 的 ``document_created_by`` 私有哨兵：区分「没传」与「显式传 None」，
#: 让默认行为（文档创建者与题目创建者同一个人）与「测识题管道形状」两种调用方式共存一个签名。
_UNSET: Any = object()


async def _seed_question(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID,
    created_by: UUID | None = None,
    document_created_by: Any = _UNSET,
    visibility: QuestionVisibility = QuestionVisibility.PRIVATE,
    status: QuestionStatus = QuestionStatus.APPROVED,
    document_status: DocumentStatus = DocumentStatus.COMPLETE,
    stem: str = "示例题干",
    created_at: datetime | None = None,
) -> tuple[UUID, UUID]:
    """一份文档 + 一节 + 一道题，返回 ``(document_id, question_id)``。

    ``document_created_by`` 缺省时与 ``created_by`` 相同（多数测试不关心两者的差异）；
    显式传入时可以摆出识题管道真正写出来的形状——``questions.created_by IS NULL`` 但
    ``documents.created_by`` 是上传的教师（``ingestion/repository.py::persist_question``
    的 INSERT 从不写前者，docs/rebuild/11 final-fix Task 1）。
    """
    effective_document_created_by = created_by if document_created_by is _UNSET else document_created_by
    async with session_factory() as session:
        document = Document(
            tenant_id=tenant_id,
            created_by=effective_document_created_by,
            name="批量操作测试卷",
            mime_type="application/pdf",
            page_count=1,
            status=document_status,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一节")
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            created_by=created_by,
            number="1",
            type=QuestionType.SINGLE,
            stem=stem,
            answer="A",
            analysis="",
            answer_status=AnswerStatus.PRESENT,
            page_number=1,
            bbox=_BBOX,
            status=status,
            visibility=visibility,
            created_at=created_at or datetime(2026, 9, 27, 2, 0, tzinfo=UTC),
        )
        session.add(question)
        await session.commit()
        return document.id, question.id


@pytest_asyncio.fixture(loop_scope="session")
async def merge_group(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> tuple[UUID, UUID]:
    """两份文档各一道内容相同的题，经 ``enter_bank_for_document`` 合并成一组；返回

    ``(main_question_id, other_question_id)``（更早创建的那道当主版本，两道都有答案，
    ``main_rank_key`` 用创建时间兜底）。
    """
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    stem = "下列说法最符合本文观点的一项是（    ）"
    options = [{"key": "A", "content": "甲说法"}, {"key": "B", "content": "乙说法"}]
    created: list[tuple[Document, Question]] = []
    async with session_factory() as session:
        for offset, name in enumerate(("合并卷·甲", "合并卷·乙")):
            document = Document(
                tenant_id=tenant_id,
                created_by=owner_id,
                name=name,
                mime_type="application/pdf",
                page_count=1,
                status=DocumentStatus.COMPLETE,
                created_at=datetime(2026, 9, 27, 3, 0, tzinfo=UTC) + timedelta(minutes=offset),
            )
            session.add(document)
            await session.flush()
            section = DocumentSection(tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一节")
            session.add(section)
            await session.flush()
            question = Question(
                tenant_id=tenant_id,
                document_id=document.id,
                section_id=section.id,
                created_by=owner_id,
                number="1",
                type=QuestionType.SINGLE,
                stem=stem,
                options=options,
                answer="A",
                analysis="",
                answer_status=AnswerStatus.PRESENT,
                page_number=1,
                bbox=_BBOX,
                status=QuestionStatus.APPROVED,
                created_at=datetime(2026, 9, 27, 3, 0, tzinfo=UTC) + timedelta(minutes=offset),
            )
            session.add(question)
            await session.flush()
            created.append((document, question))
        for document, _question in created:
            await enter_bank_for_document(session, tenant_id=tenant_id, document=document)
        await session.commit()
        main, other = created[0][1], created[1][1]
        await session.refresh(main)
        await session.refresh(other)
        assert main.merge_group_id is not None
        assert main.merge_group_id == other.merge_group_id
        return main.id, other.id


async def _folder_row(session_factory: SessionFactory, folder_id: UUID) -> UUID | None:
    async with session_factory() as session:
        row = (
            await session.execute(select(Question.folder_id).where(Question.id == folder_id))
        ).scalar_one_or_none()
        return row


async def _question_row(session_factory: SessionFactory, question_id: UUID) -> Question | None:
    async with session_factory() as session:
        return (
            await session.execute(select(Question).where(Question.id == question_id))
        ).scalar_one_or_none()


# ── POST /questions/batch-move ───────────────────────────────────────────────


async def test_move_to_folder_updates_folder_id(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    _, q1 = await _seed_question(session_factory, tenant_id=tenant_id, created_by=owner_id)
    _, q2 = await _seed_question(session_factory, tenant_id=tenant_id, created_by=owner_id)
    async with session_factory() as session:
        folder = QuestionFolder(tenant_id=tenant_id, parent_id=None, name="数学")
        session.add(folder)
        await session.commit()
        folder_id = folder.id

    response = await client.post(
        "/questions/batch-move",
        headers=_auth(mint_token()),
        json={"ids": [str(q1), str(q2)], "folderId": str(folder_id)},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["moved"] == 2
    assert body["folderId"] == str(folder_id)
    async with session_factory() as session:
        rows = (
            await session.execute(select(Question.folder_id).where(Question.id.in_([q1, q2])))
        ).scalars().all()
    assert set(rows) == {folder_id}


async def test_move_to_unfiled_with_null_folder_id(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    _, question_id = await _seed_question(session_factory, tenant_id=tenant_id, created_by=owner_id)
    async with session_factory() as session:
        folder = QuestionFolder(tenant_id=tenant_id, parent_id=None, name="待归档")
        session.add(folder)
        await session.commit()
        folder_id = folder.id
    token = mint_token()
    first = await client.post(
        "/questions/batch-move",
        headers=_auth(token),
        json={"ids": [str(question_id)], "folderId": str(folder_id)},
    )
    assert first.status_code == 200, first.text

    response = await client.post(
        "/questions/batch-move",
        headers=_auth(token),
        json={"ids": [str(question_id)], "folderId": None},
    )

    assert response.status_code == 200, response.text
    assert response.json()["folderId"] is None
    assert await _folder_row(session_factory, question_id) is None


async def test_move_missing_folder_id_key_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.post(
        "/questions/batch-move", headers=_auth(mint_token()), json={"ids": [str(uuid4())]}
    )
    assert response.status_code == 422, response.text


async def test_move_nonexistent_folder_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(session_factory, tenant_id=tenant_id)
    response = await client.post(
        "/questions/batch-move",
        headers=_auth(mint_token()),
        json={"ids": [str(question_id)], "folderId": str(uuid4())},
    )
    assert response.status_code == 404, response.text


async def test_move_cross_tenant_question_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    _, other_tenant_question = await _seed_question(
        session_factory, tenant_id=seeded_teacher.other_tenant.id
    )
    response = await client.post(
        "/questions/batch-move",
        headers=_auth(mint_token()),
        json={"ids": [str(other_tenant_question)], "folderId": None},
    )
    assert response.status_code == 404, response.text


async def test_move_over_500_ids_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    ids = [str(uuid4()) for _ in range(501)]
    response = await client.post(
        "/questions/batch-move", headers=_auth(mint_token()), json={"ids": ids, "folderId": None}
    )
    assert response.status_code == 422, response.text


async def test_move_deduplicates_repeated_ids(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=seeded_teacher.user.id
    )
    response = await client.post(
        "/questions/batch-move",
        headers=_auth(mint_token()),
        json={"ids": [str(question_id), str(question_id)], "folderId": None},
    )
    assert response.status_code == 200, response.text
    assert response.json()["moved"] == 1


async def test_move_main_version_moves_the_whole_group(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    merge_group: tuple[UUID, UUID],
) -> None:
    main_id, other_id = merge_group
    async with session_factory() as session:
        folder = QuestionFolder(tenant_id=seeded_teacher.home_tenant.id, parent_id=None, name="合并组文件夹")
        session.add(folder)
        await session.commit()
        folder_id = folder.id

    response = await client.post(
        "/questions/batch-move",
        headers=_auth(mint_token()),
        json={"ids": [str(main_id)], "folderId": str(folder_id)},
    )

    assert response.status_code == 200, response.text
    assert response.json()["moved"] == 2
    assert await _folder_row(session_factory, main_id) == folder_id
    assert await _folder_row(session_factory, other_id) == folder_id


# ── POST /questions/batch-delete ─────────────────────────────────────────────


async def test_delete_success_cascades_assets_regions_and_tags(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    document_id, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=owner_id
    )
    async with session_factory() as session:
        tag = Tag(tenant_id=tenant_id, name="删除测试标签")
        session.add(tag)
        await session.flush()
        session.add(QuestionTag(tenant_id=tenant_id, question_id=question_id, tag_id=tag.id))
        session.add(
            QuestionAsset(
                tenant_id=tenant_id,
                question_id=question_id,
                kind="figure",
                role="question",
                crop_key=crop_key(document_id, question_id, uuid4()),
                bbox=_BBOX,
            )
        )
        await session.commit()
        tag_id = tag.id

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 200, response.text
    assert response.json()["deleted"] == 1
    async with session_factory() as session:
        assert (await session.get(Question, question_id)) is None
        assert (
            await session.execute(select(QuestionTag).where(QuestionTag.question_id == question_id))
        ).first() is None
        assert (
            await session.execute(select(QuestionAsset).where(QuestionAsset.question_id == question_id))
        ).first() is None
        # 孤儿标签（只被这道题用过）应当一并被清掉。
        assert (await session.get(Tag, tag_id)) is None


async def test_delete_pdf_extracted_question_uses_document_uploader_as_effective_owner(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    """final-fix Task 1（B-C1）：识题管道从不写 ``questions.created_by``——种一道形状与它

    一致的题（``created_by=None``，所属文档的上传者是当前教师），批量删除必须把它当成
    教师自己上传的题，而不是一律 404（此前的缺陷：几乎全部 PDF 导入题都删不掉）。
    """
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    _, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=None, document_created_by=owner_id
    )

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 200, response.text
    assert response.json()["deleted"] == 1
    assert await _question_row(session_factory, question_id) is None


async def test_delete_pdf_extracted_question_under_a_colleagues_document_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
) -> None:
    """同样的形状（``created_by=None``），但文档是同事上传的——有效创建者是同事，仍然拒绝。"""
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(
        session_factory,
        tenant_id=tenant_id,
        created_by=None,
        document_created_by=seeded_second_teacher.id,
    )

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 404, response.text
    assert await _question_row(session_factory, question_id) is not None


async def test_delete_when_question_and_document_creator_are_both_missing_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    """两条外键都是 NULL（题目自己没有创建者，所属文档的上传者账号也已经被删除）：

    有效创建者也是 ``None``，教师的身份对不上任何一边，仍然拒绝——这是唯一真正应该
    被拒绝的形状。
    """
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=None, document_created_by=None
    )

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 404, response.text
    assert await _question_row(session_factory, question_id) is not None


async def test_delete_question_whose_document_is_in_another_tenant_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    """final-fix 残留 2：题目自己的 ``tenant_id`` 是本租户（过第一道存在性检查），但它的

    ``document_id`` 被摆成指向另一个租户的文档——今天的写路径走不到这个形状（上游各处的
    过滤本该保证不了），但 ``Question`` 与 ``Document`` 的内连接不能因此悄悄把它排除在批量
    删除之外（R8：不静默把题从批量操作里摘掉），必须整批 404。内存 SQLite 不开外键
    （``tests/api/conftest.py`` 模块 docstring），允许直接摆出这个不一致的形状来测。
    """
    tenant_id = seeded_teacher.home_tenant.id
    other_tenant_id = seeded_teacher.other_tenant.id
    owner_id = seeded_teacher.user.id
    async with session_factory() as session:
        foreign_document = Document(
            tenant_id=other_tenant_id,
            name="别的租户的文档",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
        )
        session.add(foreign_document)
        await session.commit()
        foreign_document_id = foreign_document.id

    _, question_id = await _seed_question(session_factory, tenant_id=tenant_id, created_by=owner_id)
    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id == question_id).values(document_id=foreign_document_id)
        )
        await session.commit()

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 404, response.text
    assert await _question_row(session_factory, question_id) is not None


async def test_delete_a_colleagues_question_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=seeded_second_teacher.id
    )

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 404, response.text
    assert await _question_row(session_factory, question_id) is not None


async def test_delete_keeps_a_tag_still_used_by_another_question(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    _, victim_id = await _seed_question(session_factory, tenant_id=tenant_id, created_by=owner_id)
    _, survivor_id = await _seed_question(session_factory, tenant_id=tenant_id, created_by=owner_id)
    async with session_factory() as session:
        tag = Tag(tenant_id=tenant_id, name="共用标签")
        session.add(tag)
        await session.flush()
        session.add(QuestionTag(tenant_id=tenant_id, question_id=victim_id, tag_id=tag.id))
        session.add(QuestionTag(tenant_id=tenant_id, question_id=survivor_id, tag_id=tag.id))
        await session.commit()
        tag_id = tag.id

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(victim_id)]}
    )

    assert response.status_code == 200, response.text
    async with session_factory() as session:
        assert (await session.get(Tag, tag_id)) is not None


async def test_delete_storage_cleanup_failure_only_counts(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    document_id, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=owner_id
    )
    key = crop_key(document_id, question_id, uuid4())
    async with session_factory() as session:
        session.add(
            QuestionAsset(
                tenant_id=tenant_id,
                question_id=question_id,
                kind="figure",
                role="question",
                crop_key=key,
                bbox=_BBOX,
            )
        )
        await session.commit()

    async def _always_fails(keys: list[str], *, bucket: Any) -> list[str]:
        return list(keys)

    monkeypatch.setattr(memory_storage, "delete_many", _always_fails)

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["deleted"] == 1
    assert body["fileCleanupFailures"] == 1


async def test_delete_commits_before_deleting_storage_objects(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """final-fix Task 3（B-Minor-1）：对象删除必须跑在这次请求真正提交之后——不是

    ``get_session`` 依赖退出栈里那次「响应已经发出之后」的提交，是处理函数自己在删对象
    之前显式发出的那次。用两个 spy 记录调用顺序：``AsyncSession.commit``（不是 SAVEPOINT
    释放的 ``nested.commit()``，那是另一个对象的方法，不会被这个 spy 拦到）与
    ``store.delete_many``，断言前者先发生。
    """
    tenant_id = seeded_teacher.home_tenant.id
    owner_id = seeded_teacher.user.id
    document_id, question_id = await _seed_question(
        session_factory, tenant_id=tenant_id, created_by=owner_id
    )
    key = crop_key(document_id, question_id, uuid4())
    async with session_factory() as session:
        session.add(
            QuestionAsset(
                tenant_id=tenant_id,
                question_id=question_id,
                kind="figure",
                role="question",
                crop_key=key,
                bbox=_BBOX,
            )
        )
        await session.commit()

    events: list[str] = []
    original_commit = AsyncSession.commit

    async def _commit_spy(self: AsyncSession) -> None:
        events.append("commit")
        await original_commit(self)

    async def _delete_many_spy(keys: list[str], *, bucket: Any) -> list[str]:
        events.append("delete_many")
        return []

    monkeypatch.setattr(AsyncSession, "commit", _commit_spy)
    monkeypatch.setattr(memory_storage, "delete_many", _delete_many_spy)

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(question_id)]}
    )

    assert response.status_code == 200, response.text
    assert "commit" in events
    assert "delete_many" in events
    assert events.index("commit") < events.index("delete_many")


async def test_delete_school_admin_can_delete_school_visibility_question(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: Any,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(
        session_factory,
        tenant_id=tenant_id,
        created_by=seeded_teacher.user.id,
        visibility=QuestionVisibility.SCHOOL,
    )

    response = await client.post(
        "/questions/batch-delete",
        headers=_auth(mint_token(sub=seeded_school_admin.casdoor_id)),
        json={"ids": [str(question_id)]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["deleted"] == 1


async def test_delete_school_admin_cannot_delete_private_question(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: Any,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    _, question_id = await _seed_question(
        session_factory,
        tenant_id=tenant_id,
        created_by=seeded_teacher.user.id,
        visibility=QuestionVisibility.PRIVATE,
    )

    response = await client.post(
        "/questions/batch-delete",
        headers=_auth(mint_token(sub=seeded_school_admin.casdoor_id)),
        json={"ids": [str(question_id)]},
    )

    assert response.status_code == 404, response.text


async def test_delete_via_main_id_deletes_whole_merge_group(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    merge_group: tuple[UUID, UUID],
) -> None:
    main_id, other_id = merge_group
    async with session_factory() as session:
        group_id = (
            await session.execute(select(Question.merge_group_id).where(Question.id == main_id))
        ).scalar_one()

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(main_id)]}
    )

    assert response.status_code == 200, response.text
    assert response.json()["deleted"] == 2
    async with session_factory() as session:
        assert (await session.get(Question, main_id)) is None
        assert (await session.get(Question, other_id)) is None
        assert (await session.get(QuestionMergeGroup, group_id)) is None


async def test_delete_via_non_main_id_also_deletes_whole_merge_group(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    merge_group: tuple[UUID, UUID],
) -> None:
    main_id, other_id = merge_group

    response = await client.post(
        "/questions/batch-delete", headers=_auth(mint_token()), json={"ids": [str(other_id)]}
    )

    assert response.status_code == 200, response.text
    assert response.json()["deleted"] == 2
    async with session_factory() as session:
        assert (await session.get(Question, main_id)) is None
        assert (await session.get(Question, other_id)) is None


# ── GET /documents 排除合成文档（R14）──────────────────────────────────────


async def test_list_documents_excludes_generated_documents(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    tenant_id = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        # 两份都记在调用方名下（终审 C1：列表只列自己上传的），排除合成文档靠的只能是 mime_type。
        normal = Document(
            tenant_id=tenant_id,
            name="正常原卷",
            mime_type="application/pdf",
            page_count=1,
            created_by=seeded_teacher.user.id,
        )
        generated = Document(
            tenant_id=tenant_id,
            name="AI 变式 · 正常原卷",
            mime_type=GENERATED_DOCUMENT_MIME,
            page_count=0,
            status=DocumentStatus.COMPLETE,
            created_by=seeded_teacher.user.id,
        )
        session.add_all([normal, generated])
        await session.commit()
        normal_id = normal.id

    response = await client.get(
        "/documents", headers=_auth(mint_token()), params={"pageSize": "100"}
    )

    assert response.status_code == 200, response.text
    ids = {item["id"] for item in response.json()["items"]}
    assert str(normal_id) in ids
    async with session_factory() as session:
        generated_id_rows = (
            await session.execute(select(Document.id).where(Document.mime_type == GENERATED_DOCUMENT_MIME))
        ).scalars().all()
    assert all(str(gid) not in ids for gid in generated_id_rows)
