"""B4：运营端配额总览与跨租户用量聚合的请求/响应模型。"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel
from jianti_domains.billing.quota import QuotaOnExceed, QuotaPeriod
from jianti_domains.model_calls import ModelProfileScope


class PlatformQuotaListParams(PageParams):
    #: 租户名模糊匹配（不区分大小写）。
    q: str | None = None


class PlatformQuotaLimitsOut(CamelModel):
    max_input_tokens: int | None
    max_output_tokens: int | None
    max_pages: int | None
    max_variations: int | None


class PlatformQuotaUsedOut(CamelModel):
    input_tokens: int
    output_tokens: int
    pages: int
    variations: int


class PlatformQuotaBreachOut(CamelModel):
    limit_name: str
    used: int
    limit: int
    blocking: bool


class PlatformQuotaOut(CamelModel):
    tenant_id: UUID
    tenant_name: str
    tenant_status: str
    period: QuotaPeriod
    on_exceed: QuotaOnExceed
    window_start: datetime
    window_end: datetime
    reset_at: datetime
    limits: PlatformQuotaLimitsOut
    #: 仅平台供给（platform scope）的用量，页数按 (文档, 页码) 去重。
    used: PlatformQuotaUsedOut
    breaches: list[PlatformQuotaBreachOut]
    #: 至少有一档突破（无论 block/warn）。
    breaching: bool


class PlatformUsageRowOut(CamelModel):
    tenant_id: UUID
    tenant_name: str
    #: platform / tenant / personal 分开出行，成本不混算。
    scope: ModelProfileScope
    month: str
    #: 存在的配置是其 UUID 字符串；已删除的归入 ``deleted:{provider}:{model}`` 桶。
    profile_key: str
    display_name: str | None
    provider: str
    model: str
    deleted: bool
    input_tokens: int
    output_tokens: int
    #: 缓存输入 + 缓存输出。
    cached_tokens: int
    pages: int
    #: 没有任何已定价记录时为 null（前端显示未定价），绝不是 0。
    cost_cny: float | None
    unpriced_record_count: int


class PlatformUsageSubtotalOut(CamelModel):
    """租户 x scope 小计；``tenant_id`` 为 null 时是全平台该 scope 的总计。"""

    tenant_id: UUID | None
    tenant_name: str | None
    scope: ModelProfileScope
    input_tokens: int
    output_tokens: int
    cached_tokens: int
    pages: int
    cost_cny: float | None
    unpriced_record_count: int


class PlatformUsageSummaryOut(CamelModel):
    month: str
    items: list[PlatformUsageRowOut]
    subtotals: list[PlatformUsageSubtotalOut]
    #: 每个 scope 一行的总计。
    totals: list[PlatformUsageSubtotalOut]
