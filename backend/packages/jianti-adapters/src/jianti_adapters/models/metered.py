"""``MeteredModel``——把配额前置检查与用量落库包在另一个 ``ModelPort`` 外面。自身也

实现 ``ModelPort``，因此领域服务（08 的识题服务、11 的变式服务）只需要认识
``ModelPort``，连 ``jianti_domains.billing`` 这个名字都不必出现在它们的 import 里——
契约不是靠自觉守住，而是结构上不可能违反。装配（``jianti_api/deps.py::model()``）
发生在 adapters 层，那里没有 import-linter 的 independence 契约。
"""

from __future__ import annotations

from collections.abc import AsyncIterator

from jianti_adapters.models.metering import ensure_quota, record_usage_safe
from jianti_core.types import TenantContext
from jianti_domains.billing.ports import QuotaPort, UsageRecordDraft, UsageSinkPort
from jianti_domains.model_calls import ModelCallRequest, TokenUsage
from jianti_domains.ports import ModelCallResult, ModelDelta, ModelPort


def _draft(ctx: TenantContext, request: ModelCallRequest, usage: TokenUsage) -> UsageRecordDraft:
    return UsageRecordDraft(
        tenant_id=ctx.tenant_id,
        model_profile_id=request.profile.profile_id,
        user_id=ctx.user_id,
        scope=request.profile.scope,
        document_id=request.meter.document_id,
        page_number=request.meter.page_number,
        page_count=request.meter.page_count,
        purpose=request.meter.purpose,
        provider=request.profile.protocol.value,
        model=request.profile.model,
        usage=usage,
        prices=request.profile.prices,
    )


class MeteredModel:
    """构造参数里的 ``ctx``/``quota``/``sink`` 都对应一次请求（或一个 worker 任务）的

    生命周期——``jianti_api/deps.py::model()`` 与未来 08 阶段 ``jianti_worker`` 侧的
    装配根各自构造一个新实例，不跨请求复用。
    """

    def __init__(
        self, inner: ModelPort, *, quota: QuotaPort, sink: UsageSinkPort, ctx: TenantContext
    ) -> None:
        self._inner = inner
        self._quota = quota
        self._sink = sink
        self._ctx = ctx

    def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        return self._stream_impl(request)

    async def _stream_impl(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        await ensure_quota(self._quota, self._sink, ctx=self._ctx, request=request)
        async for delta in self._inner.stream(request):
            if delta.done:
                # ModelPort.stream 的契约保证这是恰好一帧的终帧，且 usage 已经归一化
                # 挂好——写用量发生在这个正常控制流里，不是 finally：异步生成器被调用方
                # 提前 break 时抛的是 GeneratorExit，之后任何 await 都会变成
                # RuntimeError（教师中途关掉页面就会复现），finally 里的 await 会撞上这个。
                await record_usage_safe(self._sink, _draft(self._ctx, request, delta.usage or TokenUsage()))
            yield delta

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:
        await ensure_quota(self._quota, self._sink, ctx=self._ctx, request=request)
        result = await self._inner.complete(request)
        await record_usage_safe(self._sink, _draft(self._ctx, request, result.usage))
        return result
