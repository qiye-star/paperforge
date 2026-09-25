"""用量写入失败不影响主流程的黄金测试（07 §4.3 / 验收清单第 10 条）。

``record_usage_safe`` 是全系统唯一吞掉用量写入异常的地方；``MeteredModel`` 端到端验证
即使写用量炸了，``stream()``/``complete()`` 仍然把模型的真实结果原样交给调用方。
"""

from __future__ import annotations

import logging
from datetime import datetime
from uuid import uuid4

import pytest
from pydantic import SecretStr

from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.metering import record_usage_safe
from jianti_core.types import Role, TenantContext
from jianti_domains.billing.ports import UsageRecordDraft
from jianti_domains.billing.quota import QuotaLimits, QuotaUsage
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelPrices,
    ModelProfileScope,
    ModelProtocol,
    ResolvedModelProfile,
    TokenUsage,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelCallResult, ModelDelta


class _NoQuota:
    async def current(self, tenant_id: object) -> tuple[QuotaLimits, ...]:
        return ()


class _AlwaysFailsToInsert:
    """模拟数据库写入失败——磁盘满、约束冲突、连接池耗尽，任何真实原因都一样。"""

    async def period_total(self, tenant_id: object, start: datetime, end: datetime) -> QuotaUsage:
        return QuotaUsage()

    async def insert(self, draft: UsageRecordDraft) -> None:
        raise RuntimeError("simulated database failure")


def _draft(usage: TokenUsage) -> UsageRecordDraft:
    return UsageRecordDraft(
        tenant_id=uuid4(),
        model_profile_id=uuid4(),
        user_id=uuid4(),
        scope=ModelProfileScope.PLATFORM,
        document_id=None,
        page_number=None,
        page_count=1,
        purpose=UsagePurpose.PAGE_EXTRACTION,
        provider="anthropic-messages",
        model="claude",
        usage=usage,
        prices=ModelPrices(),
    )


def _profile() -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=ModelProtocol.ANTHROPIC_MESSAGES,
        scope=ModelProfileScope.PLATFORM,
        base_url="https://api.example.test/v1",
        model="claude",
        api_key=SecretStr("sk-test"),
        timeout_seconds=90.0,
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


def _ctx() -> TenantContext:
    return TenantContext(tenant_id=uuid4(), role=Role.TEACHER, user_id=uuid4())


# ── record_usage_safe 本身 ────────────────────────────────────────────────


async def test_record_usage_safe_swallows_the_exception(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.ERROR, logger="jianti.models")
    # 不抛——这是这条测试真正要证明的事：调用方不需要 try/except 包住它。
    await record_usage_safe(_AlwaysFailsToInsert(), _draft(TokenUsage(input_tokens=100)))
    assert "用量记录写入失败" in caplog.text


async def test_record_usage_safe_skips_empty_usage_without_touching_the_sink() -> None:
    """四项全零的用量不写库（旧实现同款判定）——顺带验证这种情况下压根不会调用

    会失败的 ``insert()``，不是"调用了但异常被吞"。
    """
    calls: list[UsageRecordDraft] = []

    class _Spy:
        async def period_total(self, tenant_id: object, start: datetime, end: datetime) -> QuotaUsage:
            return QuotaUsage()

        async def insert(self, draft: UsageRecordDraft) -> None:
            calls.append(draft)

    await record_usage_safe(_Spy(), _draft(TokenUsage()))
    assert calls == []


# ── MeteredModel 端到端：写用量失败不影响主流程返回值 ─────────────────────


async def test_complete_returns_the_real_result_even_when_usage_write_fails() -> None:
    inner = ScriptedModel(
        result=ModelCallResult(
            text="识别结果",
            usage=TokenUsage(input_tokens=50, output_tokens=10),
            profile_id=uuid4(),
            model="claude",
        )
    )
    metered = MeteredModel(inner, quota=_NoQuota(), sink=_AlwaysFailsToInsert(), ctx=_ctx())

    result = await metered.complete(_request())

    assert result.text == "识别结果"
    assert result.usage.input_tokens == 50


async def test_stream_yields_all_deltas_even_when_usage_write_fails() -> None:
    async def _drain(port: MeteredModel, request: ModelCallRequest) -> list[ModelDelta]:
        return [d async for d in port.stream(request)]

    inner = ScriptedModel(
        deltas=[
            ModelDelta(text="第一块"),
            ModelDelta(text="第二块"),
            ModelDelta(done=True, usage=TokenUsage(input_tokens=30, output_tokens=8)),
        ]
    )
    metered = MeteredModel(inner, quota=_NoQuota(), sink=_AlwaysFailsToInsert(), ctx=_ctx())

    deltas = await _drain(metered, _request())

    assert [d.text for d in deltas if d.text] == ["第一块", "第二块"]
    assert deltas[-1].done is True


async def test_stream_does_not_call_insert_when_usage_is_never_reported() -> None:
    """终帧没有 usage（比如某个网关压根不上报用量）——不该尝试写一条全零的记录。"""
    calls: list[UsageRecordDraft] = []

    class _Spy:
        async def period_total(self, tenant_id: object, start: datetime, end: datetime) -> QuotaUsage:
            return QuotaUsage()

        async def insert(self, draft: UsageRecordDraft) -> None:
            calls.append(draft)

    inner = ScriptedModel(deltas=[ModelDelta(text="内容"), ModelDelta(done=True, usage=None)])
    metered = MeteredModel(inner, quota=_NoQuota(), sink=_Spy(), ctx=_ctx())

    deltas = [d async for d in metered.stream(_request())]

    assert deltas[-1].done is True
    assert calls == []
