"""``RequestContextMiddleware``：request id 生成/传播、结构化 access log、500 兜底。

**纯 ASGI 中间件，不是 ``BaseHTTPMiddleware``。** 后者在独立的 anyio task 里跑下游应用
（FastAPI 自己在 ``applications.py`` 的注释里点名了这个 contextvars 复制问题），且历来与
``StreamingResponse``/SSE 的断连检测冲突——``/healthz/stream`` 现在就是 SSE，08 阶段还要加
真实的识题进度推送，不能踩这个坑。

request id **总是自己生成，忽略入站头**：nginx 不设 ``X-Request-Id``（见 ``deploy/nginx``），
没有可信边界，接受客户端值就是一个无界基数的日志键，还是日志注入面。08 阶段如果 worker 要
跟 API 关联同一个 id，再在这里加一条有条件的放宽，写进这段注释里。

request id 同时写进两个地方，因为它们回答不同的问题：``scope["state"]["request_id"]`` 是
``jianti_api.errors`` 里几个异常处理器读的权威来源（它们拿到的是 ``Request``，
``Request.state`` 就是懒加载包装这个 dict）；``jianti_core.logging.request_id_var`` 这个
contextvar 是给 ``jianti_adapters`` 深处那些拿不到 ``Request`` 对象的代码（比如一条慢查询
告警）读的。

**这里是唯一的 500 兜底**，理由见 ``jianti_api.errors`` 模块文档字符串：``ServerErrorMiddleware``
在所有用户中间件外面，那里产生的响应永远拿不到这里补的 ``X-Request-Id``。
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from jianti_api.errors import build_problem_body
from jianti_core.ids import new_request_id
from jianti_core.logging import request_id_var

_access_logger = logging.getLogger("jianti.access")
_error_logger = logging.getLogger("jianti.error")


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_id = new_request_id()
        scope.setdefault("state", {})
        scope["state"]["request_id"] = request_id
        request_id_token = request_id_var.set(request_id)

        response_started = False
        status_code: int | None = None
        started_at = time.monotonic()

        async def wrapped_send(message: Message) -> None:
            nonlocal response_started, status_code
            if message["type"] == "http.response.start":
                response_started = True
                status_code = message["status"]
                headers = [*message.get("headers", []), (b"x-request-id", request_id.encode("ascii"))]
                message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, wrapped_send)
        except Exception:
            # 走到这里的异常一定没被 jianti_api.errors 里任何一个 handler 接住——那些都注册在
            # ExceptionMiddleware 上，位置在这层中间件的下游。这里能看到的只剩真正的 bug。
            _error_logger.exception(
                "unhandled exception",
                extra={"request_id": request_id, "path": scope.get("path", "")},
            )
            if response_started:
                # 响应已经开始发送（典型是 SSE 流中途炸了），这时候再塞一个 JSON body
                # 只会产生一个畸形响应；只能让异常继续往外抛，由 ASGI 服务器按协议中断连接。
                raise
            status_code = 500
            await _send_fallback_500(send, path=str(scope.get("path", "")), request_id=request_id)
        finally:
            duration_ms = round((time.monotonic() - started_at) * 1000, 1)
            _access_logger.info(
                "access",
                extra={
                    "request_id": request_id,
                    "method": scope.get("method", ""),
                    "path": scope.get("path", ""),
                    "status": status_code,
                    "duration_ms": duration_ms,
                },
            )
            request_id_var.reset(request_id_token)


async def _send_fallback_500(send: Send, *, path: str, request_id: str) -> None:
    body_dict: dict[str, Any] = build_problem_body(
        code="internal_error",
        status=500,
        title="服务器内部错误",
        detail="服务器内部错误",
        instance=path,
        request_id=request_id,
        retryable=False,
    )
    body = json.dumps(body_dict, ensure_ascii=False).encode("utf-8")
    await send(
        {
            "type": "http.response.start",
            "status": 500,
            "headers": [
                (b"content-type", b"application/problem+json"),
                (b"x-request-id", request_id.encode("ascii")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})
