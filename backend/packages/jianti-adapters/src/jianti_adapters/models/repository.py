"""``jianti_domains.billing.ports`` 两个 Protocol 的 SQL 实现：``SqlQuotaRepository``、

``SqlUsageRepository``——外加供 ``jianti_worker``（stage 08 T14）使用的
``ScopedQuotaRepository``/``ScopedUsageRepository``。

## 为什么 worker 不能直接复用 ``SqlQuotaRepository``/``SqlUsageRepository``

两者的构造函数都要求调用方传入一个**请求级** ``AsyncSession``（``SqlQuotaRepository.
current()``、``SqlUsageRepository.period_total()`` 都直接用它）——这在 ``jianti_api``
里没问题：一次 HTTP 请求生命周期很短，请求级 session 撑得住。但 ``jianti_worker`` 的
``extract_document`` 任务是一次可能跑几分钟的整卷流式识别，没有、也不应该有一个贯穿
全程的"请求级" session——像 ``SqlUsageRepository.insert()`` 自己的 docstring 说的那样，
借用一个长期持有的 session 做偶发的小查询/小写入，会让那条连接在整个多分钟的流式调用期间
处于 idle-in-transaction 状态。``ScopedQuotaRepository``/``ScopedUsageRepository`` 就是
把同一条"每次调用自开一个短 ``session_scope()``"的纪律套在 ``QuotaPort``/``UsageSinkPort``
上，供没有请求级 session 的调用方（``jianti_worker`` 的装配根）使用——不重新实现任何
配额/用量逻辑，只是各自内部转发给一个临时构造的 ``SqlQuotaRepository``/
``SqlUsageRepository`` 实例。
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.billing import TenantQuota, UsageRecord
from jianti_adapters.db.session import session_scope
from jianti_domains.billing.cost import calculate_cost
from jianti_domains.billing.ports import UsageRecordDraft
from jianti_domains.billing.quota import QuotaLimits, QuotaUsage
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose

__all__ = [
    "ScopedQuotaRepository",
    "ScopedUsageRepository",
    "SqlQuotaRepository",
    "SqlUsageRepository",
]


class SqlQuotaRepository:
    """实现 ``QuotaPort``。用调用方传入的请求级 ``session`` 就够——这是纯读取，

    读失败不会被谁悄悄吞掉（``ensure_quota`` 不 catch 它），跟请求共用事务没有风险，
    与 ``SqlUsageRepository.insert()`` 必须独立事务的理由不冲突（那是写路径且异常会被
    ``record_usage_safe`` 吞掉，见该仓储的说明）。
    """

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def current(self, tenant_id: UUID) -> tuple[QuotaLimits, ...]:
        stmt = select(TenantQuota).where(TenantQuota.tenant_id == tenant_id)
        rows = (await self._session.execute(stmt)).scalars().all()
        return tuple(
            QuotaLimits(
                period=row.period,
                on_exceed=row.on_exceed,
                max_input_tokens=row.max_input_tokens,
                max_output_tokens=row.max_output_tokens,
                max_pages=row.max_pages,
                max_variations=row.max_variations,
            )
            for row in rows
        )


class SqlUsageRepository:
    """实现 ``UsageSinkPort``。

    ``period_total()`` 用请求级 ``session``（同 ``SqlQuotaRepository`` 的理由）。

    ``insert()`` **必须**开自己的短事务（``session_scope()``），不能借用请求级
    session——一次失败的 INSERT 会把那个 session 标记为待回滚，异常在
    ``jianti_adapters.models.metering.record_usage_safe`` 里被吞掉之后，请求剩下的
    ORM 操作会以 ``PendingRollbackError`` 复活，正是这个仓储要防的失败模式（07 §4.3）。
    """

    def __init__(self, session: AsyncSession, tenant_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id

    async def period_total(self, tenant_id: UUID, start: datetime, end: datetime) -> QuotaUsage:
        base_filter = and_(
            UsageRecord.tenant_id == tenant_id,
            UsageRecord.scope == ModelProfileScope.PLATFORM,  # 07 §5.1：只对平台供给计额
            UsageRecord.created_at >= start,
            UsageRecord.created_at < end,
        )
        tokens_stmt = select(
            func.coalesce(func.sum(UsageRecord.input_tokens), 0),
            func.coalesce(func.sum(UsageRecord.output_tokens), 0),
        ).where(base_filter)
        input_tokens, output_tokens = (await self._session.execute(tokens_stmt)).one()

        # 页数按 (document_id, page_number) 去重计数——避免同一页因重试而被算两次
        # （移植旧 summarizeModelUsage 的语义，见 docs/rebuild/07 执行计划 §5.2）。
        # 用"DISTINCT 子查询 + COUNT(*)"而不是 COUNT(DISTINCT (a, b))——后者用
        # tuple_() 构造的复合 DISTINCT 在 PostgreSQL 上没问题，但 SQLite（tests/api/ 的
        # 测试替身）编译它会报 "row value misused"；子查询写法两边都能跑，
        # tests/api/test_usage.py 与 tests/integration/test_usage_window.py 都覆盖到。
        distinct_pages = (
            select(UsageRecord.document_id, UsageRecord.page_number)
            .where(
                base_filter,
                UsageRecord.purpose == UsagePurpose.PAGE_EXTRACTION,
                UsageRecord.document_id.is_not(None),
                UsageRecord.page_number.is_not(None),
            )
            .distinct()
            .subquery()
        )
        pages_stmt = select(func.count()).select_from(distinct_pages)
        pages = (await self._session.execute(pages_stmt)).scalar_one()

        variations_stmt = (
            select(func.count())
            .select_from(UsageRecord)
            .where(base_filter, UsageRecord.purpose == UsagePurpose.VARIATION_GENERATION)
        )
        variations = (await self._session.execute(variations_stmt)).scalar_one()

        return QuotaUsage(
            input_tokens=int(input_tokens),
            output_tokens=int(output_tokens),
            pages=pages,
            variations=variations,
        )

    async def insert(self, draft: UsageRecordDraft) -> None:
        cost = calculate_cost(draft.usage, draft.prices)
        async with session_scope() as session:
            session.add(
                UsageRecord(
                    tenant_id=draft.tenant_id,
                    model_profile_id=draft.model_profile_id,
                    user_id=draft.user_id,
                    scope=draft.scope,
                    document_id=draft.document_id,
                    page_number=draft.page_number,
                    page_count=draft.page_count,
                    purpose=draft.purpose,
                    provider=draft.provider,
                    model=draft.model,
                    input_tokens=draft.usage.input_tokens,
                    output_tokens=draft.usage.output_tokens,
                    cached_input_tokens=draft.usage.cached_input_tokens,
                    cached_output_tokens=draft.usage.cached_output_tokens,
                    input_price_per_million=draft.prices.input_per_million,
                    output_price_per_million=draft.prices.output_per_million,
                    cached_input_price_per_million=draft.prices.cached_input_per_million,
                    cached_output_price_per_million=draft.prices.cached_output_per_million,
                    cost_cny=cost,
                )
            )


class ScopedQuotaRepository:
    """``QuotaPort`` 实现，供没有请求级 session 的调用方（``jianti_worker``）使用。

    见模块 docstring「为什么 worker 不能直接复用」一节——每次调用自开一个短
    ``session_scope()``，转发给一个临时的 ``SqlQuotaRepository``，不重新实现读取逻辑。
    """

    async def current(self, tenant_id: UUID) -> tuple[QuotaLimits, ...]:
        async with session_scope() as session:
            return await SqlQuotaRepository(session).current(tenant_id)


class ScopedUsageRepository:
    """``UsageSinkPort`` 实现，同上一条理由,供 ``jianti_worker`` 使用。

    构造时绑定 ``tenant_id``（与 ``SqlUsageRepository`` 一致）。``period_total()`` 是纯
    读取,每次调用自开一个短事务；``insert()`` 本来就已经自开短事务、完全不借用构造时
    传入的 session（见 ``SqlUsageRepository.insert()`` 的 docstring),这里同样只是转发,
    不重新实现那段逻辑——这次调用期间因此会短暂出现两个各自独立、都极短命的
    session_scope()（一个用来满足 ``SqlUsageRepository.__init__`` 的类型签名,一个是它
    内部真正用来写这一行的），不是长期占用。
    """

    def __init__(self, tenant_id: UUID) -> None:
        self._tenant_id = tenant_id

    async def period_total(self, tenant_id: UUID, start: datetime, end: datetime) -> QuotaUsage:
        async with session_scope() as session:
            return await SqlUsageRepository(session, self._tenant_id).period_total(tenant_id, start, end)

    async def insert(self, draft: UsageRecordDraft) -> None:
        async with session_scope() as session:
            await SqlUsageRepository(session, self._tenant_id).insert(draft)
