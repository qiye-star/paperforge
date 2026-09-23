"""上游 HTTP 状态码/传输异常 → 类型化 ``JiantiError`` 的映射。**绝不让原始的上游响应体

进入异常的 ``extra``**——``extra`` 会原样进 RFC7807 响应体，而上游响应体可能回显请求
片段（同 ``jianti_adapters.storage.minio_storage._wrap_s3_error`` 不让裸 ``S3Error`` 到达
异常处理器的理由）。上游状态码本身不敏感，放进 ``extra.provider_status`` 供运营排查；
响应体只交给调用方（``jianti_adapters.models.gateway``）记日志。
"""

from __future__ import annotations

import httpx

from jianti_core.errors import (
    JiantiError,
    ModelAuthError,
    ModelError,
    ModelNetworkError,
    ModelRateLimitedError,
    ModelRequestRejectedError,
)
from jianti_domains.billing.retry import is_retryable


def provider_error(status: int, detail: str, *, retry_after_seconds: int | None = None) -> JiantiError:
    """把一次已经确认失败（HTTP 非 2xx）的上游响应映射成固定 code 的异常。

    ``detail`` 只用来跑 ``is_retryable()`` 的文案匹配，不进 ``extra``——见模块 docstring。
    调用顺序上，这个函数假定**thinking 不兼容的嗅探已经在调用方做过**（07 §2.4 第二级，
    ``jianti_adapters.models.gateway`` 会在走到这里之前先检查 ``thinking_incompatible()``
    并直接抛 ``ThinkingModeIncompatibleError``），这里不重复做那次嗅探。

    优先级：401/403（认证问题，不可重试）→ 429（限流，携带 ``Retry-After``）→
    可重试状态码/文案模式（``ModelError`` 通用兜底）→ 其余一律
    ``ModelRequestRejectedError``（配置问题，不可重试）。
    """
    if status in (401, 403):
        return ModelAuthError(provider_status=status)
    if status == 429:
        return ModelRateLimitedError(provider_status=status, retry_after_seconds=retry_after_seconds)
    if is_retryable(status, detail):
        return ModelError(provider_status=status)
    return ModelRequestRejectedError(provider_status=status)


def wrap_transport_error(exc: httpx.TransportError) -> JiantiError:
    """连接失败（DNS、TCP、TLS 握手、连接池耗尽）——对应旧实现 ``error instanceof

    TypeError``（fetch 的连接异常）那一支。不把 ``str(exc)``（可能含内网 host/端口）
    塞进 ``extra``，同一条理由。
    """
    return ModelNetworkError()
