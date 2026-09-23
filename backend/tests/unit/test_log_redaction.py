"""日志脱敏——07 §4 风险表「API Key 明文出现在日志」的验收测试，本文档验收清单第 13 条。

两层：(1) ``redact_secrets()`` 本身的单元测试；(2) 端到端——``HttpModelGateway`` 在
上游 400/降级路径上确实会记日志，且记下的文本里绝不出现这条 profile 真实的 API Key，
即便上游响应体原样回显了它（不是罕见的假设：不少兼容网关的错误详情会把入站请求的
部分内容拼回错误信息）。
"""

from __future__ import annotations

import logging
from uuid import uuid4

import httpx
import pytest
import respx
from pydantic import SecretStr

from jianti_adapters.models.errors import redact_secrets
from jianti_adapters.models.gateway import HttpModelGateway
from jianti_core.errors import ModelError
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelPrices,
    ModelProfileScope,
    ModelProtocol,
    ResolvedModelProfile,
    UsageContext,
    UsagePurpose,
)

_REAL_SECRET = "sk-real-production-secret-do-not-leak"  # noqa: S105 -- 测试用假密钥，不是真凭据
_BASE_URL = "https://api.example.test"
_ENDPOINT_PATH = "/v1/chat/completions"


# ── redact_secrets() 本身 ──────────────────────────────────────────────


def test_redacts_a_known_secret_value_by_exact_match() -> None:
    text = f"upstream rejected request with key {_REAL_SECRET} for model x"
    redacted = redact_secrets(text, _REAL_SECRET)
    assert _REAL_SECRET not in redacted
    assert "***REDACTED***" in redacted


def test_generic_fallback_catches_an_unknown_sk_prefixed_key() -> None:
    """调用方不知道具体密钥值时（比如响应体里出现的是别的上游内部凭据），

    兜底正则仍然要拦住常见的 ``sk-...`` 形状。
    """
    text = "error: invalid key sk-anotherVendorsSecretValue1234"
    redacted = redact_secrets(text)  # 不传任何已知 secret
    assert "sk-anotherVendorsSecretValue1234" not in redacted
    assert "***REDACTED***" in redacted


def test_generic_fallback_catches_bearer_token() -> None:
    text = "request had header Authorization: Bearer abcDEF123456789token"
    redacted = redact_secrets(text)
    assert "abcDEF123456789token" not in redacted
    assert "Bearer ***REDACTED***" in redacted


def test_generic_fallback_catches_json_api_key_field() -> None:
    text = '{"error": "bad request", "apiKey": "leaked-value-123456"}'
    redacted = redact_secrets(text)
    assert "leaked-value-123456" not in redacted


def test_empty_secret_is_ignored_not_treated_as_a_match_everything_pattern() -> None:
    """``redact_secrets(text, "")``——空字符串不能被当成"替换成 REDACTED 的通配符"，

    那样会把整段无关文本都吃掉。
    """
    text = "completely unrelated error message"
    assert redact_secrets(text, "") == text


# ── 端到端：HttpModelGateway 的降级路径确实记日志，且日志里没有真实密钥 ──────


def _profile() -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
        scope=ModelProfileScope.PLATFORM,
        base_url=f"{_BASE_URL}/v1",
        model="test-model",
        api_key=SecretStr(_REAL_SECRET),
        timeout_seconds=30.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _request() -> ModelCallRequest:
    return ModelCallRequest(
        profile=_profile(),
        system="系统提示",
        text="用户输入",
        meter=UsageContext(purpose=UsagePurpose.PAGE_EXTRACTION),
    )


@pytest.mark.respx(base_url=_BASE_URL)
async def test_gateway_logs_upstream_error_body_with_the_real_key_redacted(
    respx_mock: respx.MockRouter, caplog: pytest.LogCaptureFixture
) -> None:
    """上游把（假设的）请求密钥原样回显进 500 错误详情——这是最坏情况：如果不脱敏，

    真实 Key 会直接进服务端日志文件。断言日志里完全不出现明文密钥，但日志本身确实
    被写了（不是"因为没记日志所以自然没有"这种假阳性）。
    """
    respx_mock.post(_ENDPOINT_PATH).mock(
        return_value=httpx.Response(500, text=f"internal error, received key={_REAL_SECRET}")
    )
    gateway = HttpModelGateway()

    with caplog.at_level(logging.WARNING, logger="jianti.models"), pytest.raises(ModelError):
        await gateway.complete(_request())

    assert _REAL_SECRET not in caplog.text
    assert "上游返回" in caplog.text
    assert "***REDACTED***" in caplog.text


@pytest.mark.respx(base_url=_BASE_URL)
async def test_gateway_logs_the_400_degradation_ladder_with_the_real_key_redacted(
    respx_mock: respx.MockRouter, caplog: pytest.LogCaptureFixture
) -> None:
    """400 降级路径的两次响应体都要被记录（尝试重发 + 重发后仍失败），且两条日志

    都不包含真实密钥。
    """
    respx_mock.post(_ENDPOINT_PATH).mock(
        side_effect=[
            httpx.Response(400, text=f"bad request, key={_REAL_SECRET}"),
            httpx.Response(400, text=f"still bad, key={_REAL_SECRET}"),
        ]
    )
    gateway = HttpModelGateway()

    with caplog.at_level(logging.WARNING, logger="jianti.models"), pytest.raises(ModelError):
        await gateway.complete(_request())

    assert _REAL_SECRET not in caplog.text
    assert caplog.text.count("***REDACTED***") >= 2
