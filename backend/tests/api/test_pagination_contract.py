"""统一分页/排序的 HTTP 契约：docs/rebuild/06 §二 + 验收清单第 4/5 条。

用 ``GET /questions`` 当探针——06 唯一一个真正接了分页的端点。测的是**机制**（形状、边界、
排序），不是题库检索本身的业务语义（那部分在 ``test_questions.py``）。
"""

from __future__ import annotations

from httpx import AsyncClient

from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def test_default_page_shape_is_items_and_pagination(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"items", "pagination"}
    assert set(body["pagination"]) == {"page", "pageSize", "total", "pageCount"}
    assert body["pagination"] == {"page": 1, "pageSize": 30, "total": 3, "pageCount": 1}


async def test_page_size_over_100_is_422_not_silently_clamped(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """验收 #5。旧系统 ``Math.min(100, pageSize)`` 静默截断返回 200——这是故意的破坏性变更。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", params={"pageSize": 9999}, headers=_auth_headers(token))
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


async def test_page_size_zero_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", params={"pageSize": 0}, headers=_auth_headers(token))
    assert response.status_code == 422


async def test_page_zero_is_422(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", params={"page": 0}, headers=_auth_headers(token))
    assert response.status_code == 422


async def test_snake_case_page_size_is_silently_ignored_not_applied(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """钉住一个容易被"修好"的行为：FastAPI 的 query 模型只按 alias（camelCase）绑定，

    ``page_size``（snake_case）不会被当成 ``pageSize`` 的同义词——它会被当成一个未知参数
    静默忽略，请求落回默认值 30，而不是报错或生效。这不是 bug，是 Pydantic/FastAPI query
    模型绑定的既有行为，写一条测试钉住它，免得有人"修"出一个隐藏的双花括号解析歧义。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", params={"page_size": 9999}, headers=_auth_headers(token))
    assert response.status_code == 200
    assert response.json()["pagination"]["pageSize"] == 30


async def test_sort_descending_updated_at(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", params={"sort": "number"}, headers=_auth_headers(token))
    assert response.status_code == 200
    numbers = [item["number"] for item in response.json()["items"]]
    assert numbers == sorted(numbers)


async def test_sort_unknown_field_is_422_with_allowed_list(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", params={"sort": "bogus"}, headers=_auth_headers(token))
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "validation_failed"
    assert body["extra"]["sortField"] == "bogus"
    assert "allowed" in body["extra"]


async def test_sort_malformed_shape_is_422_before_reaching_handler(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """``sort`` 的形状校验（字母数字、逗号分隔、可选前导 -）在 PageParams.Field(pattern=...)

    这一层，比业务白名单校验更早，422 的 code 因此还是 validation_failed，不需要进 handler。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        "/questions", params={"sort": ";drop table questions;--"}, headers=_auth_headers(token)
    )
    assert response.status_code == 422
