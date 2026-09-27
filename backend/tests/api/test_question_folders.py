"""``POST /question-folders`` / ``PATCH /question-folders/{id}`` / ``DELETE /question-folders/{id}``

（docs/rebuild/11 Task 6）：题库文件夹的创建、改名/移动、删除。规则（8 层深度、名称规范化、
环检测）在 ``jianti_domains.bank.folders``，这里只测端点接线——鉴权、参数解析、错误码、
``questionCount`` 回执、跨租户 404。

真正的并发去重（两个事务同时建同名）在 ``tests/integration/test_question_folders.py`` 打真实
Postgres——api 测试跑在共享单连接的内存 SQLite 上，写"并发"测试会被串行化、假绿（同
``test_question_tags.py`` 模块 docstring 的说明）。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question, QuestionFolder
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _create(client: AsyncClient, token: str, *, name: str, parent_id: object = None):
    body: dict[str, object] = {"name": name}
    if parent_id is not None:
        body["parentId"] = str(parent_id)
    return await client.post("/question-folders", headers=_auth(token), json=body)


async def _folder_row(session_factory: SessionFactory, folder_id: str) -> QuestionFolder | None:
    async with session_factory() as session:
        return (
            await session.execute(select(QuestionFolder).where(QuestionFolder.id == UUID(folder_id)))
        ).scalar_one_or_none()


@pytest_asyncio.fixture(loop_scope="session")
async def bank_question(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> Question:
    """一份**在题库里**的题（文档 ``complete`` + 题目 ``approved``），供 ``questionCount``/

    删除非空校验挂靠——放进某个文件夹前先建好，测试里再点 ``folder_id``。
    """
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="文件夹测试卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.COMPLETE,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id, document_id=document.id, ordinal=1, label="第一节"
        )
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document.id,
            section_id=section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="文件夹测试题",
            page_number=1,
            bbox={"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
            status=QuestionStatus.APPROVED,
        )
        session.add(question)
        await session.commit()
        return question


# ── POST /question-folders ───────────────────────────────────────────────────


async def test_create_root_folder(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="数学")

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["parentId"] is None
    assert body["name"] == "数学"
    assert body["questionCount"] == 0


async def test_create_child_folder(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent = (await _create(client, token, name="数学")).json()

    response = await _create(client, token, name="压轴题", parent_id=parent["id"])

    assert response.status_code == 201, response.text
    assert response.json()["parentId"] == parent["id"]


async def test_create_normalizes_name_whitespace(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="  数学   压轴题 ")
    assert response.status_code == 201, response.text
    assert response.json()["name"] == "数学 压轴题"


async def test_create_invalid_name_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="数学/物理")
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_create_ninth_level_is_folder_depth_exceeded(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent_id: str | None = None
    for level in range(8):  # 建满 8 层
        created = await _create(client, token, name=f"第{level}层", parent_id=parent_id)
        assert created.status_code == 201, created.text
        parent_id = created.json()["id"]

    response = await _create(client, token, name="第9层", parent_id=parent_id)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "folder_depth_exceeded"


async def test_create_duplicate_sibling_name_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    first = await _create(client, token, name="重复文件夹")
    assert first.status_code == 201, first.text

    response = await _create(client, token, name="重复文件夹")

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_create_duplicate_sibling_name_is_case_insensitive(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    first = await _create(client, token, name="ABC")
    assert first.status_code == 201, first.text

    response = await _create(client, token, name="abc")

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_create_duplicate_sibling_name_with_non_ascii_uppercase_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """final-fix Task 4（B-Minor-2）：``func.lower(QuestionFolder.name) == name.lower()`` 一侧

    在 DB 里 lower、一侧在 Python 里 lower——非 ASCII 大写字符（这里用希腊字母 Ω）在两边算出
    不一样的结果：SQLite 的 ``lower()`` 只认 ASCII，``Ω专题`` 原样不变；Python 的
    ``str.lower()`` 按全 Unicode 规则把它变成 ``ω专题``。两侧因此永远比不出「相等」，即使
    创建的是**逐字节相同**的名字，重名检查也形同虚设（此前探测结果：创建两次都是 201）。
    两侧都改成 ``func.lower()`` 之后必须 409；纯 ASCII 的大小写不敏感（``Math``/``math``）
    继续 409（``test_create_duplicate_sibling_name_is_case_insensitive`` 已覆盖，不重复）。
    """
    token = mint_token()
    first = await _create(client, token, name="Ω专题")
    assert first.status_code == 201, first.text

    response = await _create(client, token, name="Ω专题")

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_create_same_name_under_different_parents_is_allowed(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent_a = (await _create(client, token, name="父A")).json()
    parent_b = (await _create(client, token, name="父B")).json()

    first = await _create(client, token, name="同名子文件夹", parent_id=parent_a["id"])
    second = await _create(client, token, name="同名子文件夹", parent_id=parent_b["id"])

    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text


async def test_create_missing_parent_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="孤儿", parent_id=uuid4())
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"


async def test_create_requires_auth(client: AsyncClient) -> None:
    response = await client.post("/question-folders", json={"name": "无主"})
    assert response.status_code == 401


# ── PATCH /question-folders/{id} ─────────────────────────────────────────────


async def test_patch_renames_folder(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="旧名字")).json()

    response = await client.patch(
        f"/question-folders/{folder['id']}", headers=_auth(token), json={"name": "新名字"}
    )

    assert response.status_code == 200, response.text
    assert response.json()["name"] == "新名字"
    assert response.json()["parentId"] is None  # 只传 name，parentId 不动


async def test_patch_without_parent_id_does_not_move(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """``parentId`` 缺省 = 不动——即使当前就在某个父文件夹下面。"""
    token = mint_token()
    parent = (await _create(client, token, name="父")).json()
    child = (await _create(client, token, name="子", parent_id=parent["id"])).json()

    response = await client.patch(
        f"/question-folders/{child['id']}", headers=_auth(token), json={"name": "改名的子"}
    )

    assert response.status_code == 200, response.text
    assert response.json()["parentId"] == parent["id"]


async def test_patch_explicit_null_parent_id_moves_to_root(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent = (await _create(client, token, name="父")).json()
    child = (await _create(client, token, name="子", parent_id=parent["id"])).json()

    response = await client.patch(
        f"/question-folders/{child['id']}", headers=_auth(token), json={"parentId": None}
    )

    assert response.status_code == 200, response.text
    assert response.json()["parentId"] is None


async def test_patch_moves_to_another_parent(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent_a = (await _create(client, token, name="父A")).json()
    parent_b = (await _create(client, token, name="父B")).json()
    child = (await _create(client, token, name="子", parent_id=parent_a["id"])).json()

    response = await client.patch(
        f"/question-folders/{child['id']}", headers=_auth(token), json={"parentId": parent_b["id"]}
    )

    assert response.status_code == 200, response.text
    assert response.json()["parentId"] == parent_b["id"]


async def test_patch_move_into_own_descendant_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    grandparent = (await _create(client, token, name="祖")).json()
    parent = (await _create(client, token, name="父", parent_id=grandparent["id"])).json()

    response = await client.patch(
        f"/question-folders/{grandparent['id']}",
        headers=_auth(token),
        json={"parentId": parent["id"]},
    )

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_patch_move_to_self_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="自环")).json()

    response = await client.patch(
        f"/question-folders/{folder['id']}", headers=_auth(token), json={"parentId": folder["id"]}
    )

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_patch_rename_to_duplicate_sibling_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    await _create(client, token, name="占用中")
    folder = (await _create(client, token, name="待改名")).json()

    response = await client.patch(
        f"/question-folders/{folder['id']}", headers=_auth(token), json={"name": "占用中"}
    )

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_patch_missing_folder_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.patch(
        f"/question-folders/{uuid4()}", headers=_auth(mint_token()), json={"name": "无主"}
    )
    assert response.status_code == 404, response.text


async def test_patch_cross_tenant_folder_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = QuestionFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校文件夹")
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id

    response = await client.patch(
        f"/question-folders/{foreign_id}", headers=_auth(mint_token()), json={"name": "改名"}
    )
    assert response.status_code == 404, response.text


async def test_patch_requires_auth(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    folder = (await _create(client, mint_token(), name="鉴权")).json()
    response = await client.patch(f"/question-folders/{folder['id']}", json={"name": "改名"})
    assert response.status_code == 401


# ── DELETE /question-folders/{id} ────────────────────────────────────────────


async def test_delete_empty_folder_is_204(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="空文件夹")).json()

    response = await client.delete(f"/question-folders/{folder['id']}", headers=_auth(token))

    assert response.status_code == 204, response.text
    assert await _folder_row(session_factory, folder["id"]) is None


async def test_delete_folder_with_child_folder_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent = (await _create(client, token, name="有孩子")).json()
    await _create(client, token, name="孩子", parent_id=parent["id"])

    response = await client.delete(f"/question-folders/{parent['id']}", headers=_auth(token))

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "folder_not_empty"


async def test_delete_folder_with_question_is_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    bank_question: Question,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="有题")).json()
    async with session_factory() as session:
        question = await session.get(Question, bank_question.id)
        assert question is not None
        question.folder_id = UUID(folder["id"])
        await session.commit()

    response = await client.delete(f"/question-folders/{folder['id']}", headers=_auth(token))

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "folder_not_empty"


async def test_delete_folder_counts_any_status_question_not_just_bank_cards(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    """删除校验按**任何状态**的题——``questionCount`` 只数在题库里的卡片，但删除前的非空
    校验必须把待复核（未入库）的题也算进去，否则删除会悄悄丢弃一道还没审完的题。
    """
    token = mint_token()
    folder = (await _create(client, token, name="待复核占用")).json()
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="待复核卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.REVIEWING,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id, document_id=document.id, ordinal=1, label="第一节"
        )
        session.add(section)
        await session.flush()
        session.add(
            Question(
                tenant_id=seeded_teacher.home_tenant.id,
                document_id=document.id,
                section_id=section.id,
                number="1",
                type=QuestionType.SINGLE,
                stem="待复核题",
                page_number=1,
                bbox={"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
                status=QuestionStatus.PENDING,
                folder_id=UUID(folder["id"]),
            )
        )
        await session.commit()

    response = await client.delete(f"/question-folders/{folder['id']}", headers=_auth(token))

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "folder_not_empty"


async def test_delete_missing_folder_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.delete(f"/question-folders/{uuid4()}", headers=_auth(mint_token()))
    assert response.status_code == 404, response.text


async def test_delete_cross_tenant_folder_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = QuestionFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校文件夹2")
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id

    response = await client.delete(f"/question-folders/{foreign_id}", headers=_auth(mint_token()))
    assert response.status_code == 404, response.text


async def test_delete_requires_auth(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    folder = (await _create(client, mint_token(), name="鉴权删除")).json()
    response = await client.delete(f"/question-folders/{folder['id']}")
    assert response.status_code == 401


# ── questionCount 口径 ────────────────────────────────────────────────────────


async def test_question_count_reflects_bank_cards_in_the_folder(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    bank_question: Question,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="计数文件夹")).json()
    async with session_factory() as session:
        question = await session.get(Question, bank_question.id)
        assert question is not None
        question.folder_id = UUID(folder["id"])
        await session.commit()

    response = await client.patch(
        f"/question-folders/{folder['id']}", headers=_auth(token), json={"name": "计数文件夹"}
    )

    assert response.status_code == 200, response.text
    assert response.json()["questionCount"] == 1


@pytest.mark.parametrize("status", [QuestionStatus.PENDING, QuestionStatus.NEEDS_ATTENTION])
async def test_question_count_excludes_questions_not_in_the_bank(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    bank_question: Question,
    status: QuestionStatus,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="未入库计数")).json()
    async with session_factory() as session:
        question = await session.get(Question, bank_question.id)
        assert question is not None
        question.folder_id = UUID(folder["id"])
        question.status = status
        await session.commit()

    response = await client.patch(
        f"/question-folders/{folder['id']}", headers=_auth(token), json={"name": "未入库计数"}
    )

    assert response.status_code == 200, response.text
    assert response.json()["questionCount"] == 0
