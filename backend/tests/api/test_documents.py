"""``GET /documents/{id}`` —— 06 唯一一个带真实查询的原卷端点，外加两个契约占位。

验收 #3（``docs/rebuild/06``）的核心断言在这里之外——无路由 404 在 ``test_errors.py`` 已经
覆盖；这里测的是有路由、有真实处理器时的 404（不存在的 id / 跨租户 id）与 200 两条路径。
"""

from __future__ import annotations

from uuid import uuid4

from httpx import AsyncClient

from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def test_get_document_returns_own_document(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/documents/{seeded_questions.document.id}", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["id"] == str(seeded_questions.document.id)
    assert body["name"] == "示例试卷"
    assert body["pageCount"] == 1


async def test_get_document_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.other_document.id}", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_get_document_missing_id_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/documents/{uuid4()}", headers=_auth_headers(token))
    assert response.status_code == 404


async def test_get_document_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get(f"/documents/{uuid4()}")
    assert response.status_code == 401


async def test_document_review_stub_returns_not_implemented(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.document.id}/review", headers=_auth_headers(token)
    )
    assert response.status_code == 501
    assert response.json()["extra"]["stage"] == "10"


async def test_delete_document_stub_returns_not_implemented(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """取代旧系统 DELETE /api/documents/{id} 携带 JSON body 的两处之一——POST + body。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/delete",
        headers=_auth_headers(token),
        json={"mode": "source_only"},
    )
    assert response.status_code == 501
    assert response.json()["code"] == "not_implemented"


async def test_delete_document_rejects_invalid_mode(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/delete",
        headers=_auth_headers(token),
        json={"mode": "bogus"},
    )
    assert response.status_code == 422
