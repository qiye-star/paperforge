"""上游 HTTP 状态码/传输异常 → 类型化 ``JiantiError`` 的映射。**绝不让原始的上游响应体

进入异常的 ``extra``**——``extra`` 会原样进 RFC7807 响应体，而上游响应体可能回显请求
片段（同 ``jianti_adapters.storage.minio_storage._wrap_s3_error`` 不让裸 ``S3Error`` 到达
异常处理器的理由）。上游状态码本身不敏感，放进 ``extra.provider_status`` 供运营排查；
响应体只交给调用方（``jianti_adapters.models.gateway``）记日志。
"""

from __future__ import annotations

import re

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

_REDACTED = "***REDACTED***"

#: 兜底正则——覆盖"调用方不知道具体密钥值"或"响应体里回显的是另一个上游内部凭据"
#: 这两种 ``redact_secrets(text, known_secret)`` 精确替换覆盖不到的情况。三条分别对应：
#: 常见 API Key 前缀（``sk-...``，直接整段替换，不需要捕获组）、
#: ``Authorization: Bearer <token>``、JSON 里的 ``"apiKey"``/``"api_key"`` 字段
#: （后两条只替换捕获到的密钥部分，保留前后的 ``Bearer ``/引号——Python 的 ``re`` 不支持
#: 变长 lookbehind，这里用捕获组 + 回填前缀代替）。07 §4「日志中 API Key 已脱敏」的
#: 兜底防线。
_SK_PATTERN = re.compile(r"sk-[A-Za-z0-9_-]{10,}")
_BEARER_PATTERN = re.compile(r"([Bb]earer )([A-Za-z0-9._-]{10,})")
_JSON_KEY_PATTERN = re.compile(r'(["\']api[_-]?[Kk]ey["\']\s{0,3}:\s{0,3}["\'])([^"\']{6,})(["\'])')


def redact_secrets(text: str, *secrets: str) -> str:
    """把 ``text`` 里可能出现的 API Key 抹掉，供**将要写进日志**的文本使用。

    只用于日志——绝不能反过来拿它给异常的 ``extra``"脱敏后放行"；那条规则依然是完全
    不放行（见模块顶部 docstring：``extra`` 永远不装原始上游响应体，脱敏与否都不装）。
    双重防线：先精确替换调用方已知的密钥值（最常见场景：上游把请求头原样回显进错误
    详情），再跑一遍兜底正则覆盖调用方不知道具体值的情况。
    """
    redacted = text
    for secret in secrets:
        if secret:
            redacted = redacted.replace(secret, _REDACTED)
    redacted = _SK_PATTERN.sub(_REDACTED, redacted)
    redacted = _BEARER_PATTERN.sub(rf"\1{_REDACTED}", redacted)
    return _JSON_KEY_PATTERN.sub(rf"\1{_REDACTED}\3", redacted)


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
