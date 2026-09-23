"""RFC7807 错误信封的机制测试：type/title/status/code/detail/instance/requestId/retryable/extra、

500 兜底、``X-Request-Id`` 响应头。具体 14 条错误码本身的 class/status/retryable 对照已经在
``tests/unit/test_error_catalog.py`` 里断言过，这里不重复——只测「信封包装」这一层机制对不对。

**在一次性的 ``FastAPI()`` 夹具上测**，绝不往真实的 ``jianti_api.main.app`` 加假路由——
那会把这些调试用的 ``/boom/*`` 路径也编进 ``openapi.json``，污染契约。真 app 只用来测
两条不需要额外路由就能触发的结构性情况：无路由 404、方法不支持 405。
"""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest_asyncio
from fastapi import FastAPI, Query
from httpx import ASGITransport, AsyncClient

from jianti_api.errors import install_error_handlers
from jianti_api.middleware import RequestContextMiddleware
from jianti_core.errors import ExportBusyError, NotFoundError, ReviewNotReadyError


def _build_error_app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(RequestContextMiddleware)
    install_error_handlers(app)

    @app.get("/boom/not-found")
    async def boom_not_found() -> None:
        raise NotFoundError()

    @app.get("/boom/review-not-ready")
    async def boom_review_not_ready() -> None:
        raise ReviewNotReadyError("缺少第 3、7 页，请重新上传补齐", missing_page_numbers=[3, 7])

    @app.get("/boom/export-busy")
    async def boom_export_busy() -> None:
        raise ExportBusyError()

    @app.get("/boom/plain-exception")
    async def boom_plain_exception() -> None:
        raise ZeroDivisionError("division by zero -- must never reach the client")

    @app.get("/boom/validation")
    async def boom_validation(page_size: int = Query(..., le=100)) -> dict[str, int]:
        return {"pageSize": page_size}

    return app


@pytest_asyncio.fixture(loop_scope="session")
async def error_client() -> AsyncIterator[AsyncClient]:
    transport = ASGITransport(app=_build_error_app())
    async with AsyncClient(transport=transport, base_url="http://test") as async_client:
        yield async_client


async def test_jianti_error_envelope_has_all_rfc7807_fields(error_client: AsyncClient) -> None:
    response = await error_client.get("/boom/not-found")
    assert response.status_code == 404
    body = response.json()
    assert body["type"] == "https://jianti.app/errors/not_found"
    assert body["title"] == "资源不存在"
    assert body["status"] == 404
    assert body["code"] == "not_found"
    assert body["detail"] == "资源不存在"
    assert body["instance"] == "/boom/not-found"
    assert body["retryable"] is False
    assert body["requestId"]


async def test_request_id_header_matches_body(error_client: AsyncClient) -> None:
    response = await error_client.get("/boom/not-found")
    assert response.headers["x-request-id"] == response.json()["requestId"]


async def test_extra_keys_are_camelized(error_client: AsyncClient) -> None:
    response = await error_client.get("/boom/review-not-ready")
    body = response.json()
    assert body["extra"]["missingPageNumbers"] == [3, 7]
    assert "missing_page_numbers" not in body["extra"]


async def test_retry_after_header_set_when_declared(error_client: AsyncClient) -> None:
    response = await error_client.get("/boom/export-busy")
    assert response.status_code == 429
    assert response.headers["retry-after"] == "5"
    assert response.json()["retryable"] is True


async def test_missing_retry_after_omits_header(error_client: AsyncClient) -> None:
    response = await error_client.get("/boom/not-found")
    assert "retry-after" not in {key.lower() for key in response.headers}


async def test_plain_exception_becomes_500_without_leaking_python_message(
    error_client: AsyncClient,
) -> None:
    response = await error_client.get("/boom/plain-exception")
    assert response.status_code == 500
    body = response.json()
    assert body["code"] == "internal_error"
    assert "division by zero" not in response.text
    assert response.headers["x-request-id"] == body["requestId"]


async def test_request_validation_error_envelope(error_client: AsyncClient) -> None:
    response = await error_client.get("/boom/validation", params={"page_size": 9999})
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "validation_failed"
    assert body["type"] == "https://jianti.app/errors/validation_failed"
    assert isinstance(body["extra"]["errors"], list)
    assert body["extra"]["errors"]


async def test_missing_required_query_param_is_also_validation_failed(
    error_client: AsyncClient,
) -> None:
    response = await error_client.get("/boom/validation")
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


# ── 对真实 app：不需要额外路由就能触发的两种结构性情况 ────────────


async def test_no_matching_route_is_not_found_on_real_app(client: AsyncClient) -> None:
    response = await client.get("/this-route-does-not-exist")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_wrong_method_is_method_not_allowed_with_allow_header(client: AsyncClient) -> None:
    response = await client.post("/healthz")
    assert response.status_code == 405
    body = response.json()
    assert body["code"] == "method_not_allowed"
    assert "allow" in {key.lower() for key in response.headers}
