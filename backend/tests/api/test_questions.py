"""``GET /questions``、``GET /questions/{id}`` —— 06 唯一两个带真实查询的题库端点。

分页/排序**机制**（``{items,pagination}`` 形状、422 边界、``sort`` 解析）在
``tests/api/test_pagination_contract.py`` 里单独测，这里只测查询本身：租户过滤、
跨租户 404、契约占位端点确实占位。
"""

from __future__ import annotations

from uuid import uuid4

from httpx import AsyncClient

from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def test_list_questions_only_returns_own_tenant_rows(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["pagination"]["total"] == 3
    returned_ids = {item["id"] for item in body["items"]}
    assert returned_ids == {str(q.id) for q in seeded_questions.questions}
    assert str(seeded_questions.other_question.id) not in returned_ids


async def test_get_question_returns_own_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    target = seeded_questions.questions[0]
    response = await client.get(f"/questions/{target.id}", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["id"] == str(target.id)
    assert body["number"] == target.number
    assert body["score"] == 0.0  # Numeric(6,2) 默认值必须序列化成纯 number，不是字符串


async def test_get_question_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """跨租户访问一律 404，不是 403——全系统规则（docs/rebuild/01 §2.3）。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/questions/{seeded_questions.other_question.id}", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_get_question_missing_id_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/questions/{uuid4()}", headers=_auth_headers(token))
    assert response.status_code == 404


async def test_list_questions_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/questions")
    assert response.status_code == 401


async def test_approved_questions_only_returns_bank_cards(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """11 阶段落地（原为契约占位）：只返回题库里的卡片——``seeded_questions`` 的文档还没 ``complete``，
    里面已通过的题不在题库里。完整行为见 ``tests/api/test_bank_overview.py``。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions/approved", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    assert response.json() == []


async def test_literal_path_approved_does_not_get_swallowed_by_id_route(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """字面量路径必须先于参数路径声明——否则 /questions/approved 会被当成一个 UUID 解析，

    返回令人困惑的 422 而不是命中真正的处理器。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions/approved", headers=_auth_headers(token))
    assert response.status_code != 422


async def test_batch_delete_rejects_empty_ids(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post("/questions/batch-delete", headers=_auth_headers(token), json={"ids": []})
    assert response.status_code == 422


async def test_batch_delete_rejects_more_than_500_ids(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    ids = [str(uuid4()) for _ in range(501)]
    response = await client.post("/questions/batch-delete", headers=_auth_headers(token), json={"ids": ids})
    assert response.status_code == 422
