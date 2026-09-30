"""校管的文档对象访问（终审 I4，决策 E5）：只读本校 ``school`` 题（或已被本校试卷 / 作业引用的题）挂着的图。

教师的原卷、页图、私人题的图一律 404；上传票据（写）只给上传者本人，校管拿老师的文档 id 签不出覆盖原卷的票据。
"""

from __future__ import annotations

from httpx import AsyncClient

from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models.identity import User
from tests.api.conftest import MintTokenFn
from tests.api.test_question_visibility import (
    SessionFactory,
    VisEnv,
    _set_visibility,
)
from tests.api.test_question_visibility import vis_env as _vis_env_fixture

vis_env = _vis_env_fixture  # pytest fixture 按名注入（参数名 ``vis_env``）


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _file_status(client: AsyncClient, token: str, key: str) -> int:
    return (await client.get("/files/url", params={"key": key}, headers=_auth(token))).status_code


async def test_school_admin_reads_only_school_question_images(
    client: AsyncClient,
    mint_token: MintTokenFn,
    vis_env: VisEnv,
    seeded_school_admin: User,
    session_factory: SessionFactory,
) -> None:
    admin = mint_token(sub=seeded_school_admin.casdoor_id)
    original = f"documents/{vis_env.a_document}/original/source.pdf"
    page = f"documents/{vis_env.a_document}/pages/0001-{'a' * 64}.png"

    # 私人题的图、原卷、页图：404。
    assert await _file_status(client, admin, vis_env.a_private_key) == 404
    assert await _file_status(client, admin, original) == 404
    assert await _file_status(client, admin, page) == 404

    # 共享到校本后题图可读，原卷仍不行。
    await _set_visibility(session_factory, vis_env.a_private, QuestionVisibility.SCHOOL)
    assert await _file_status(client, admin, vis_env.a_private_key) == 200
    assert await _file_status(client, admin, original) == 404

    # 上传者本人不受影响。
    assert await _file_status(client, mint_token(sub=vis_env.teacher_a), original) == 200


async def test_school_admin_cannot_get_upload_tickets_for_a_teachers_document(
    client: AsyncClient,
    mint_token: MintTokenFn,
    vis_env: VisEnv,
    seeded_school_admin: User,
) -> None:
    response = await client.post(
        "/files/upload-url",
        json={
            "purpose": "original",
            "contentType": "application/pdf",
            "size": 1024,
            "documentId": str(vis_env.a_document),
        },
        headers=_auth(mint_token(sub=seeded_school_admin.casdoor_id)),
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
