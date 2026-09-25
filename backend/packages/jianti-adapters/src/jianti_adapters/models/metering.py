"""``ensure_quota``（07 §5.2 的拦截点）+ ``record_usage_safe``（07 §4.3 唯一一处

吞掉用量写入异常的地方）。两者都是纯编排——真正的规则在
``jianti_domains.billing.quota``/``.periods``，真正的存取在
``jianti_adapters.models.repository``。
"""

from __future__ import annotations

import logging

from jianti_core.errors import QuotaExceededError
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.billing.periods import period_bounds
from jianti_domains.billing.ports import QuotaPort, UsageRecordDraft, UsageSinkPort
from jianti_domains.billing.quota import QuotaBreach, QuotaDelta, evaluate_quota
from jianti_domains.model_calls import ModelCallRequest, ModelProfileScope, UsagePurpose

logger = logging.getLogger("jianti.models")


def _breach_to_extra(breach: QuotaBreach) -> dict[str, object]:
    """转成 JSON 安全的 dict——``QuotaBreach.period`` 是 ``QuotaPeriod`` 这个 ``StrEnum``,

    显式取 ``.value`` 而不是依赖下游序列化器"恰好"认得 StrEnum。
    """
    return {
        "limit_name": breach.limit_name,
        "period": breach.period.value,
        "used": breach.used,
        "limit": breach.limit,
        "blocking": breach.blocking,
    }


async def ensure_quota(
    quota: QuotaPort, sink: UsageSinkPort, *, ctx: TenantContext, request: ModelCallRequest
) -> None:
    """配额检查放在**调用模型之前**（07 §5.2），不要调完才发现超额。

    两处提前返回都不只是优化：``scope != platform`` 的调用花的是租户自己账号上的额度
    （决策 9），根本不该读配额表、也不该被 block 挡住；``CONNECTION_TEST`` 用途的调用
    如果也被配额拦下，"租户超额就没法测试刚粘贴的 Key"是一个持续制造工单的设计。
    """
    if request.profile.scope is not ModelProfileScope.PLATFORM:
        return
    if request.meter.purpose is UsagePurpose.CONNECTION_TEST:
        return

    limits_rows = await quota.current(ctx.tenant_id)
    if not limits_rows:
        return

    delta = QuotaDelta(
        pages=request.meter.page_count if request.meter.purpose is UsagePurpose.PAGE_EXTRACTION else 0,
        variations=1 if request.meter.purpose is UsagePurpose.VARIATION_GENERATION else 0,
    )

    all_breaches: list[QuotaBreach] = []
    for limits in limits_rows:
        start, end = period_bounds(limits.period, now())
        used = await sink.period_total(ctx.tenant_id, start, end)
        all_breaches.extend(evaluate_quota(limits, used, delta))

    blocking = [b for b in all_breaches if b.blocking]
    if blocking:
        raise QuotaExceededError(breaches=[_breach_to_extra(b) for b in blocking])
    for breach in all_breaches:
        # 走到这里的都是 on_exceed='warn' 的突破——记录但不拦截，这正是 07 §5.2 原片段
        # 那个 bug（"warn 模式在算用量之前就短路返回"）修好之后应有的行为：warn 模式
        # 确实"知道"自己超了，只是不阻止调用。
        logger.warning("配额超限（warn 模式，未拦截）：%s", _breach_to_extra(breach))


async def record_usage_safe(sink: UsageSinkPort, draft: UsageRecordDraft) -> None:
    """全系统**唯一**一个吞掉用量写入异常的地方（07 §4.3）。

    ``except Exception`` 是刻意的宽口径：写账单失败绝不能让一次已经成功、已经花掉钱的
    模型调用回滚成失败——那是拿用户已经完成的工作去赔一行统计数据。旧系统在
    ``vision-model.ts`` 里做对了、在 ``text-model.ts`` 里漏了这个 try/catch，这里让它
    只有一份实现，漏不掉。``logger.exception`` 保证它在日志里是显式的、可告警的，
    不是静默丢弃。
    """
    if draft.usage.is_empty:
        return
    try:
        await sink.insert(draft)
    except Exception:
        logger.exception("用量记录写入失败，已忽略")
