"""``/comment-templates``（13 追加需求「评语模板」）：列表合并内置预设、建 / 改 / 删、重名 409、
上限 422、只能动自己的（别的教师 / 学生 / 学校管理员 / 别的租户一律 404）。
"""

from __future__ import annotations

from typing import Any
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import MembershipRole, MembershipStatus
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_domains.enums import CommentTemplateKind
from jianti_domains.teaching.comment_templates import BUILTIN_TEMPLATES, MAX_TEMPLATES_PER_KIND
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

QUESTION_BUILTINS = list(BUILTIN_TEMPLATES[CommentTemplateKind.QUESTION])
SUBMISSION_BUILTINS = list(BUILTIN_TEMPLATES[CommentTemplateKind.SUBMISSION])


def _auth(token: str, tenant_id: UUID | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {token}"}
    if tenant_id is not None:
        headers["X-Tenant-Id"] = str(tenant_id)
    return headers


async def _list(client: AsyncClient, token: str, kind: str, tenant_id: UUID | None = None) -> Any:
    response = await client.get("/comment-templates", params={"kind": kind}, headers=_auth(token, tenant_id))
    assert response.status_code == 200, response.text
    return response.json()["items"]


async def _create(
    client: AsyncClient, token: str, text: str, kind: str = "question", tenant_id: UUID | None = None
) -> Any:
    return await client.post(
        "/comment-templates", json={"kind": kind, "text": text}, headers=_auth(token, tenant_id)
    )


# ── 列表 ────────────────────────────────────────────────────────────────────


async def test_empty_list_returns_only_builtins(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    items = await _list(client, mint_token(), "question")

    assert [item["text"] for item in items] == QUESTION_BUILTINS
    assert all(item["builtin"] is True and item["id"] is None for item in items)
    assert all(item["kind"] == "question" for item in items)
    assert set(items[0]) == {"id", "kind", "text", "builtin"}

    submission_items = await _list(client, mint_token(), "submission")
    assert [item["text"] for item in submission_items] == SUBMISSION_BUILTINS


async def test_own_templates_come_first_and_duplicate_builtins_are_hidden(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    first = await _create(client, token, "注意单位")
    assert first.status_code == 201, first.text
    second = await _create(client, token, QUESTION_BUILTINS[1])
    assert second.status_code == 201, second.text

    items = await _list(client, token, "question")

    assert [item["text"] for item in items] == [
        "注意单位",
        QUESTION_BUILTINS[1],
        *[text for text in QUESTION_BUILTINS if text != QUESTION_BUILTINS[1]],
    ]
    assert [item["builtin"] for item in items[:2]] == [False, False]
    assert items[0]["id"] == first.json()["id"]
    # 另一类不受影响。
    assert [item["text"] for item in await _list(client, token, "submission")] == SUBMISSION_BUILTINS


async def test_list_requires_valid_kind(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await client.get("/comment-templates", params={"kind": "paper"}, headers=_auth(mint_token()))
    assert response.status_code == 422


# ── 建 / 改 / 删 ────────────────────────────────────────────────────────────


async def test_create_normalizes_text_and_returns_201(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    response = await _create(client, mint_token(), "  过程  完整\n\t很好 ", kind="submission")

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["text"] == "过程 完整 很好"
    assert body["kind"] == "submission"
    assert body["builtin"] is False
    UUID(body["id"])


async def test_create_rejects_blank_and_control_characters(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    for text in ("   ", "带\x00控制符", "长" * 201):
        response = await _create(client, token, text)
        assert response.status_code == 422, (text, response.text)


async def test_create_duplicate_text_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    assert (await _create(client, token, "注意单位")).status_code == 201

    response = await _create(client, token, "  注意单位 ")

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"
    # 同文字、不同类别不算重名。
    assert (await _create(client, token, "注意单位", kind="submission")).status_code == 201


async def test_create_51st_template_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    for index in range(MAX_TEMPLATES_PER_KIND):
        assert (await _create(client, token, f"评语{index}")).status_code == 201

    response = await _create(client, token, "第五十一条")

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    # 上限按类别分开算。
    assert (await _create(client, token, "第五十一条", kind="submission")).status_code == 201
    items = await _list(client, token, "question")
    assert [item["text"] for item in items[:MAX_TEMPLATES_PER_KIND]] == [
        f"评语{index}" for index in range(MAX_TEMPLATES_PER_KIND)
    ]


async def test_update_changes_text_and_keeps_position(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    first = (await _create(client, token, "第一条")).json()
    await _create(client, token, "第二条")

    response = await client.patch(
        f"/comment-templates/{first['id']}", json={"text": " 改过的 第一条 "}, headers=_auth(token)
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        "id": first["id"],
        "kind": "question",
        "text": "改过的 第一条",
        "builtin": False,
    }
    items = await _list(client, token, "question")
    assert [item["text"] for item in items[:2]] == ["改过的 第一条", "第二条"]

    # 改成自己原来的文字不算重名。
    same = await client.patch(
        f"/comment-templates/{first['id']}", json={"text": "改过的 第一条"}, headers=_auth(token)
    )
    assert same.status_code == 200, same.text


async def test_update_to_existing_text_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    first = (await _create(client, token, "第一条")).json()
    await _create(client, token, "第二条")

    response = await client.patch(
        f"/comment-templates/{first['id']}", json={"text": "第二条"}, headers=_auth(token)
    )

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_delete_removes_template_and_builtin_reappears(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    created = (await _create(client, token, QUESTION_BUILTINS[0])).json()

    response = await client.delete(f"/comment-templates/{created['id']}", headers=_auth(token))

    assert response.status_code == 204, response.text
    assert response.content == b""
    items = await _list(client, token, "question")
    assert [item["text"] for item in items] == QUESTION_BUILTINS
    again = await client.delete(f"/comment-templates/{created['id']}", headers=_auth(token))
    assert again.status_code == 404


async def test_unknown_id_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    missing = uuid4()
    patch = await client.patch(f"/comment-templates/{missing}", json={"text": "x"}, headers=_auth(token))
    delete = await client.delete(f"/comment-templates/{missing}", headers=_auth(token))
    assert patch.status_code == 404
    assert delete.status_code == 404


# ── 越权 ────────────────────────────────────────────────────────────────────


async def test_other_teachers_templates_are_invisible_and_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
) -> None:
    mine = (await _create(client, mint_token(), "我的评语")).json()
    other_token = mint_token(sub=seeded_second_teacher.casdoor_id)

    items = await _list(client, other_token, "question")
    assert [item["text"] for item in items] == QUESTION_BUILTINS

    patch = await client.patch(
        f"/comment-templates/{mine['id']}", json={"text": "偷改"}, headers=_auth(other_token)
    )
    delete = await client.delete(f"/comment-templates/{mine['id']}", headers=_auth(other_token))
    assert patch.status_code == 404
    assert delete.status_code == 404
    # 另一位教师可以有同文字的模板（唯一约束按本人）。
    assert (await _create(client, other_token, "我的评语")).status_code == 201


async def test_student_and_school_admin_get_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_school_admin: User,
) -> None:
    mine = (await _create(client, mint_token(), "我的评语")).json()
    admin_token = mint_token(sub=seeded_school_admin.casdoor_id)

    for token in (seeded_student.token, admin_token):
        listed = await client.get("/comment-templates", params={"kind": "question"}, headers=_auth(token))
        created = await _create(client, token, "越权")
        patched = await client.patch(
            f"/comment-templates/{mine['id']}", json={"text": "x"}, headers=_auth(token)
        )
        deleted = await client.delete(f"/comment-templates/{mine['id']}", headers=_auth(token))
        assert [listed.status_code, created.status_code, patched.status_code, deleted.status_code] == [
            404,
            404,
            404,
            404,
        ]


async def test_cross_tenant_templates_are_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    """同一位教师也在另一所学校任教：那边建的模板在这边既列不出来，也改 / 删不到。"""
    other_tenant_id = seeded_teacher.other_tenant.id
    async with session_factory() as session:
        session.add(
            TenantMember(
                tenant_id=other_tenant_id,
                user_id=seeded_teacher.user.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()
    token = mint_token()
    home_tenant_id = seeded_teacher.home_tenant.id
    foreign = await _create(client, token, "二中的评语", tenant_id=other_tenant_id)
    assert foreign.status_code == 201, foreign.text
    foreign_id = foreign.json()["id"]

    items = await _list(client, token, "question", tenant_id=home_tenant_id)
    assert [item["text"] for item in items] == QUESTION_BUILTINS

    patch = await client.patch(
        f"/comment-templates/{foreign_id}", json={"text": "改"}, headers=_auth(token, home_tenant_id)
    )
    delete = await client.delete(f"/comment-templates/{foreign_id}", headers=_auth(token, home_tenant_id))
    assert patch.status_code == 404
    assert delete.status_code == 404
    other_items = await _list(client, token, "question", tenant_id=other_tenant_id)
    assert other_items[0]["text"] == "二中的评语"
