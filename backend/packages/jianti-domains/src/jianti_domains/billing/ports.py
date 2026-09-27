"""billing 领域自己的仓储接口（Protocol）。``jianti_adapters.models`` 实现它们；

``jianti_adapters.models.metering``/``metered`` 只依赖这几个接口，不直接依赖 SQLAlchemy
——与顶层 ``jianti_domains.ports`` 的 ``StoragePort``/``ModelPort`` 同一个分工原则，只是
这三个接口是 billing 领域私有的，不需要被其他领域看到，所以放在子包内部而不是顶层。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Protocol
from uuid import UUID

from jianti_domains.billing.catalog import ListingOutcome, ListStrategy
from jianti_domains.billing.quota import QuotaLimits, QuotaUsage
from jianti_domains.model_calls import ModelPrices, ModelProfileScope, TokenUsage, UsagePurpose


@dataclass(frozen=True, slots=True)
class UsageRecordDraft:
    """一条即将写入 ``usage_records`` 的行，字段与该表列一一对应（不含 ``id``/

    ``created_at``——由仓储实现的 ``insert()`` 负责生成）。价格与 ``scope`` 是**调用时的
    快照**，不是从 ``model_profile_id`` 反查（理由见 ``UsageRecord`` 模型的 docstring）。
    """

    tenant_id: UUID
    model_profile_id: UUID | None
    user_id: UUID | None
    scope: ModelProfileScope
    document_id: UUID | None
    page_number: int | None
    page_count: int
    purpose: UsagePurpose
    provider: str
    model: str
    usage: TokenUsage
    prices: ModelPrices


class QuotaPort(Protocol):
    async def current(self, tenant_id: UUID) -> tuple[QuotaLimits, ...]:
        """该租户全部配额行——``UNIQUE(tenant_id, period)`` 允许 day/month 各一条，

        所以是 0~2 条，不是 0~1 条。没配置就返回空元组——"没有配额"是正常状态不是错误
        （07 §5.2）。
        """
        ...


class UsageSinkPort(Protocol):
    async def period_total(self, tenant_id: UUID, start: datetime, end: datetime) -> QuotaUsage:
        """``[start, end)`` 半开窗口内的用量聚合，只统计 ``scope='platform'`` 的调用

        （07 §5.1："只对 scope='platform' 的调用计费计额"）。窗口由
        ``jianti_domains.billing.periods.period_bounds()`` 算好后传进来——"这个月是哪一天
        到哪一天"是纯日期算术，不该藏在实现里的一句 SQL ``date_trunc`` 后面，那样就没法
        脱离数据库单测这条规则了。
        """
        ...

    async def insert(self, draft: UsageRecordDraft) -> None:
        """写一条用量记录。**调用方（``jianti_adapters.models.metering.record_usage_safe``）

        负责吞掉这里抛出的任何异常**——用量写入失败绝不能让一次已经成功、已经花掉钱的模型
        调用回滚成失败（07 §4.3）。这个接口本身不做静默：失败就如实抛，吞不吞是调用方的事。
        """
        ...


@dataclass(frozen=True, slots=True)
class ListingTarget:
    """一次"拉取服务商模型列表"的请求（docs/rebuild/10c §2.2）。``api_key`` 只在这一次请求里用，

    实现方不得持久化或记日志。``base_url`` 已由调用方用 ``normalize_base_url`` 规整过。
    """

    base_url: str
    strategy: ListStrategy
    api_key: str | None
    query: tuple[tuple[str, str], ...] = ()


class ModelListingPort(Protocol):
    async def list_models(self, target: ListingTarget) -> ListingOutcome:
        """上游失败（401、超时、坏 JSON……）收敛成 ``ListingOutcome.failure``，不抛异常；

        只有"这个地址根本不允许访问"（内网，``PrivateNetworkBaseUrlError``）这类输入问题才抛。
        不计量——列模型不消耗 token。
        """
        ...
