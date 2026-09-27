"""领域异常 → HTTP 响应映射：docs/rebuild/06 §1.3 的 RFC7807 风格信封。

05 先接了一个最小子集（``code``/``status``/``detail``/``extra``），06 在这里把响应体扩成完整
形状——新增的四个字段（``type``/``title``/``instance``/``requestId``/``retryable``）是**加**上去
的，已有字段的含义与位置都不变，这是文档 06 §1.3 明确要求的兼容方式。

四个处理器共用一个 body 构造函数 ``build_problem_body``：

1. ``JiantiError`` —— 保持注册在基类上，Starlette 按 MRO 查找 handler，覆盖全部子类。
2. ``RequestValidationError`` —— FastAPI/Pydantic 请求体校验失败（比如 ``pageSize=9999``），
   422，``extra.errors`` 放 Pydantic 原始错误列表，**不翻译成中文**——前端从结构化字段渲染。
3. ``starlette.exceptions.HTTPException`` —— 注册在 Starlette 基类上，同时覆盖
   ``fastapi.HTTPException``（后者是前者的子类）。这条让「压根没有匹配路由」的 404、
   「方法不支持」的 405 也吐同一个信封，不需要每个端点都存在才能验证错误形状。
4. **没有第四个 ``add_exception_handler``。** 一个纯 Python bug（``ZeroDivisionError`` 之类）
   落进 FastAPI 的 ``ServerErrorMiddleware``——那个中间件在所有用户中间件的**外面**，在那里
   兜底产生的响应永远拿不到 ``jianti_api.middleware.RequestContextMiddleware`` 包装的
   ``X-Request-Id`` 响应头。真正的 500 兜底因此放在 ``RequestContextMiddleware`` 自己的
   try/except 里，直接复用这里的 ``build_problem_body``，不经过 ``add_exception_handler``。
"""

from __future__ import annotations

import math
from collections.abc import Mapping

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from fastapi.utils import is_body_allowed_for_status_code
from pydantic.alias_generators import to_camel
from starlette.exceptions import HTTPException as StarletteHTTPException

from jianti_core.errors import JiantiError
from jianti_core.ids import new_request_id
from jianti_core.logging import request_id_var

#: RFC7807 的 ``type`` 字段——一个稳定、可解析的 URI，不需要真的能访问，只需要每个 code 唯一。
ERROR_TYPE_BASE = "https://jianti.app/errors/"

#: Starlette/FastAPI 的裸 HTTPException 状态码 → 稳定 code 的映射。旧系统靠中文消息正则判断
#: 状态码，这里反过来：状态码 → 稳定 code，且只用于「压根没有 JiantiError 可抛」的结构性
#: HTTP 错误（无路由、方法不支持），业务代码永远应该抛 jianti_core.errors 里的类型化异常。
_STATUS_CODE_TO_CODE: dict[int, str] = {
    401: "unauthenticated",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    413: "payload_too_large",
    415: "unsupported_media_type",
    422: "validation_failed",
    429: "rate_limited",
}
_DEFAULT_HTTP_CODE = "http_error"

#: 每个 code 的稳定中文标题（RFC7807 的 title），与 jianti_core.errors 里各 default_message
#: 是同一个概念，只是这几个 code 没有对应的 JiantiError 子类（它们来自 Starlette 的路由/方法
#: 匹配失败，不是业务代码主动抛出的），所以单独维护一份。
_STATUS_TITLES: dict[str, str] = {
    "unauthenticated": "请先登录",
    "forbidden": "没有权限执行该操作",
    "not_found": "资源不存在",
    "method_not_allowed": "不支持的请求方法",
    "conflict": "操作与当前状态冲突",
    "payload_too_large": "上传内容超过大小限制",
    "unsupported_media_type": "不支持的文件类型",
    "validation_failed": "请求参数不合法",
    "rate_limited": "请求过于频繁，请稍后重试",
    _DEFAULT_HTTP_CODE: "请求处理失败",
}


def _camelize_extra(extra: Mapping[str, object]) -> dict[str, object]:
    """``exc.extra`` 的键是 ``**kwargs`` 来的 snake_case（``missing_page_numbers=[3, 7]``），

    但 RFC7807 响应体的其余字段与全系统出入参约定一样是 camelCase——``to_camel`` 已验证幂等，
    对已经是 camelCase 的键无害地保持不变。
    """
    return {to_camel(key): value for key, value in extra.items()}


def _request_id(request: Request) -> str:
    """优先读 ``request.state.request_id``（RequestContextMiddleware 写入的，权威来源），

    退回 contextvar，再退回临时生成一个——后两级只在测试用一次性 app 没装中间件时才会触发，
    保证响应体永远有一个 requestId，不会开天窗。
    """
    state_request_id = getattr(request.state, "request_id", None)
    if state_request_id:
        return str(state_request_id)
    context_request_id = request_id_var.get()
    if context_request_id:
        return context_request_id
    return new_request_id()


def build_problem_body(
    *,
    code: str,
    status: int,
    title: str,
    detail: str,
    instance: str,
    request_id: str,
    retryable: bool = False,
    extra: Mapping[str, object] | None = None,
) -> dict[str, object]:
    """RFC7807 响应体，键序固定：type/title/status/code/detail/instance/requestId/retryable/extra。

    ``jsonable_encoder`` 包一层是因为 ``extra`` 里经常带 UUID/datetime（比如
    ``missing_page_numbers``、变式题号列表），这些不是 JSON 原生可序列化类型。
    """
    body: dict[str, object] = {
        "type": f"{ERROR_TYPE_BASE}{code}",
        "title": title,
        "status": status,
        "code": code,
        "detail": detail,
        "instance": instance,
        "requestId": request_id,
        "retryable": retryable,
    }
    if extra:
        body["extra"] = _camelize_extra(extra)
    return jsonable_encoder(body)  # type: ignore[no-any-return]


def problem_response(
    request: Request,
    *,
    code: str,
    status: int,
    title: str,
    detail: str,
    retryable: bool = False,
    extra: Mapping[str, object] | None = None,
    retry_after_seconds: int | None = None,
) -> JSONResponse:
    body = build_problem_body(
        code=code,
        status=status,
        title=title,
        detail=detail,
        instance=request.url.path,
        request_id=_request_id(request),
        retryable=retryable,
        extra=extra,
    )
    headers: dict[str, str] = {}
    if retry_after_seconds is not None:
        headers["Retry-After"] = str(retry_after_seconds)
    return JSONResponse(
        status_code=status, content=body, headers=headers, media_type="application/problem+json"
    )


async def _handle_jianti_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, JiantiError)  # noqa: S101 -- exception-handler 签名要求 Exception，实际必为 JiantiError
    return problem_response(
        request,
        code=exc.code,
        status=exc.status,
        title=type(exc).default_message,
        detail=exc.message,
        retryable=exc.retryable,
        extra=exc.extra,
        retry_after_seconds=exc.retry_after_seconds,
    )


async def _handle_validation_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, RequestValidationError)  # noqa: S101
    title = _STATUS_TITLES["validation_failed"]
    return problem_response(
        request,
        code="validation_failed",
        status=422,
        title=title,
        detail=title,
        extra={"errors": _finite(jsonable_encoder(exc.errors()))},
    )


def _finite(value: object) -> object:
    """把 ``NaN``/``±Infinity`` 换成字符串——Python 的 ``json`` 接受这些字面量作请求体，Pydantic 拒绝后原样
    放进错误的 ``input``，而 ``JSONResponse`` 严格按 JSON 标准序列化，不换掉的话 422 会变成 500。"""
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, list):
        return [_finite(item) for item in value]
    if isinstance(value, dict):
        return {key: _finite(item) for key, item in value.items()}
    return value


async def _handle_http_exception(request: Request, exc: Exception) -> Response:
    assert isinstance(exc, StarletteHTTPException)  # noqa: S101

    if not is_body_allowed_for_status_code(exc.status_code):
        # 204/304 这类响应不允许带 body，硬塞一个 JSON 信封会违反 HTTP 语义。
        return Response(status_code=exc.status_code, headers=exc.headers)

    code = _STATUS_CODE_TO_CODE.get(exc.status_code, _DEFAULT_HTTP_CODE)
    title = _STATUS_TITLES.get(code, _STATUS_TITLES[_DEFAULT_HTTP_CODE])
    detail = str(exc.detail) if exc.detail else title
    response = problem_response(request, code=code, status=exc.status_code, title=title, detail=detail)
    if exc.headers:
        # 405 会带 Allow 头，FastAPI 自己的默认 handler 也会 honour 这个——不复刻这条，
        # 客户端就没法知道该端点到底支持哪些方法。
        for key, value in exc.headers.items():
            response.headers[key] = value
    return response


def install_error_handlers(app: FastAPI) -> None:
    app.add_exception_handler(JiantiError, _handle_jianti_error)
    app.add_exception_handler(RequestValidationError, _handle_validation_error)
    app.add_exception_handler(StarletteHTTPException, _handle_http_exception)
