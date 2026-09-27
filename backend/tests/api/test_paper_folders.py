"""``POST /paper-folders`` / ``PATCH /paper-folders/{id}`` / ``DELETE /paper-folders/{id}``

（docs/plan/12 Task 3）：卷库文件夹的创建、改名/移动、删除。规则（8 层深度、名称规范化、
环检测）在顶层 ``jianti_domains.folder_tree``（与题库文件夹共用，``scope_label="卷库"``），
这里只测端点接线——鉴权、参数解析、错误码、``paperCount`` 回执、跨租户 404。结构照抄
``tests/api/test_question_folders.py``。

真正的并发去重（两个事务同时建同名）在 ``tests/integration/test_paper_folders_db.py`` 打真实
Postgres——api 测试跑在共享单连接的内存 SQLite 上，写"并发"测试会被串行化、假绿。
"""

from __future__ import annotations

from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.papers import Paper, PaperFolder
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _create(client: AsyncClient, token: str, *, name: str, parent_id: object = None):
    body: dict[str, object] = {"name": name}
    if parent_id is not None:
        body["parentId"] = str(parent_id)
    return await client.post("/paper-folders", headers=_auth(token), json=body)


async def _folder_row(session_factory: SessionFactory, folder_id: str) -> PaperFolder | None:
    async with session_factory() as session:
        return (
            await session.execute(select(PaperFolder).where(PaperFolder.id == UUID(folder_id)))
        ).scalar_one_or_none()


async def _add_paper_in_folder(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, folder_id: str
) -> None:
    async with session_factory() as session:
        session.add(
            Paper(
                tenant_id=seeded_teacher.home_tenant.id,
                folder_id=UUID(folder_id),
                title="占位试卷",
                subtitle=None,
                settings={},
            )
        )
        await session.commit()


# ── POST /paper-folders ──────────────────────────────────────────────────────


async def test_create_root_folder(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="数学")

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["parentId"] is None
    assert body["name"] == "数学"
    assert body["paperCount"] == 0


async def test_create_child_folder(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent = (await _create(client, token, name="数学")).json()

    response = await _create(client, token, name="期中卷", parent_id=parent["id"])

    assert response.status_code == 201, response.text
    assert response.json()["parentId"] == parent["id"]


async def test_create_normalizes_name_whitespace(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="  数学   期中卷 ")
    assert response.status_code == 201, response.text
    assert response.json()["name"] == "数学 期中卷"


async def test_create_invalid_name_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="数学/物理")
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_create_name_too_long_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), name="卷" * 81)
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
    body = response.json()
    assert body["code"] == "folder_depth_exceeded"
    assert "卷库文件夹最多支持 8 层" in body["detail"]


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
    first = await _create(client, token, name="Unit")
    assert first.status_code == 201, first.text

    response = await _create(client, token, name="unit")

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_create_duplicate_sibling_name_with_trailing_space_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """规范化折叠尾部空白后与既有同级文件夹重名（brief：「单元测试」 vs 「单元测试 」）。"""
    token = mint_token()
    first = await _create(client, token, name="单元测试")
    assert first.status_code == 201, first.text

    response = await _create(client, token, name="单元测试 ")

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
    response = await client.post("/paper-folders", json={"name": "无主"})
    assert response.status_code == 401


# ── PATCH /paper-folders/{id} ────────────────────────────────────────────────


async def test_patch_renames_folder(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="旧名字")).json()

    response = await client.patch(
        f"/paper-folders/{folder['id']}", headers=_auth(token), json={"name": "新名字"}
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
        f"/paper-folders/{child['id']}", headers=_auth(token), json={"name": "改名的子"}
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
        f"/paper-folders/{child['id']}", headers=_auth(token), json={"parentId": None}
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
        f"/paper-folders/{child['id']}", headers=_auth(token), json={"parentId": parent_b["id"]}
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
        f"/paper-folders/{grandparent['id']}",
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
        f"/paper-folders/{folder['id']}", headers=_auth(token), json={"parentId": folder["id"]}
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
        f"/paper-folders/{folder['id']}", headers=_auth(token), json={"name": "占用中"}
    )

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_patch_missing_folder_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.patch(
        f"/paper-folders/{uuid4()}", headers=_auth(mint_token()), json={"name": "无主"}
    )
    assert response.status_code == 404, response.text


async def test_patch_cross_tenant_folder_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = PaperFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校卷库")
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id

    response = await client.patch(
        f"/paper-folders/{foreign_id}", headers=_auth(mint_token()), json={"name": "改名"}
    )
    assert response.status_code == 404, response.text


async def test_patch_cross_tenant_parent_id_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    """``parentId`` 指向别的租户的文件夹——``check_move`` 在本租户的 ``parents`` 映射里找不到它，
    与「父不存在」同一个处置：404。
    """
    token = mint_token()
    folder = (await _create(client, token, name="待挪动")).json()
    async with session_factory() as session:
        foreign = PaperFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="别校目标")
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id

    response = await client.patch(
        f"/paper-folders/{folder['id']}", headers=_auth(token), json={"parentId": str(foreign_id)}
    )

    assert response.status_code == 404, response.text


async def test_patch_requires_auth(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    folder = (await _create(client, mint_token(), name="鉴权")).json()
    response = await client.patch(f"/paper-folders/{folder['id']}", json={"name": "改名"})
    assert response.status_code == 401


# ── DELETE /paper-folders/{id} ───────────────────────────────────────────────


async def test_delete_empty_folder_is_204(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="空文件夹")).json()

    response = await client.delete(f"/paper-folders/{folder['id']}", headers=_auth(token))

    assert response.status_code == 204, response.text
    assert await _folder_row(session_factory, folder["id"]) is None


async def test_delete_folder_with_child_folder_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    parent = (await _create(client, token, name="有孩子")).json()
    await _create(client, token, name="孩子", parent_id=parent["id"])

    response = await client.delete(f"/paper-folders/{parent['id']}", headers=_auth(token))

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "folder_not_empty"


async def test_delete_folder_with_paper_is_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="有卷")).json()
    await _add_paper_in_folder(session_factory, seeded_teacher, folder["id"])

    response = await client.delete(f"/paper-folders/{folder['id']}", headers=_auth(token))

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "folder_not_empty"


async def test_delete_missing_folder_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.delete(f"/paper-folders/{uuid4()}", headers=_auth(mint_token()))
    assert response.status_code == 404, response.text


async def test_delete_cross_tenant_folder_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    async with session_factory() as session:
        foreign = PaperFolder(tenant_id=seeded_teacher.other_tenant.id, parent_id=None, name="他校卷库2")
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id

    response = await client.delete(f"/paper-folders/{foreign_id}", headers=_auth(mint_token()))
    assert response.status_code == 404, response.text


async def test_delete_requires_auth(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    folder = (await _create(client, mint_token(), name="鉴权删除")).json()
    response = await client.delete(f"/paper-folders/{folder['id']}")
    assert response.status_code == 401


# ── paperCount 口径 ───────────────────────────────────────────────────────────


async def test_paper_count_reflects_papers_in_the_folder(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    folder = (await _create(client, token, name="计数文件夹")).json()
    await _add_paper_in_folder(session_factory, seeded_teacher, folder["id"])

    response = await client.patch(
        f"/paper-folders/{folder['id']}", headers=_auth(token), json={"name": "计数文件夹"}
    )

    assert response.status_code == 200, response.text
    assert response.json()["paperCount"] == 1
