"""用量窗口在真实 PostgreSQL ``timestamptz`` 列上的半开区间黄金测试。

docs/rebuild/04 R4 审计第二步的字面要求：绑定的是带 tzinfo 的 ``datetime``，不是字符串
——这条只有打真实数据库才能验证，SQLite 测试替身对时区的处理与 PostgreSQL 不同，
``tests/unit/test_billing_periods.py`` 已经用纯 Python 值验证过半开语义本身，这里补的是
"这套语义在真实列类型上确实生效"。
"""

from __future__ import annotations

from datetime import datetime, timedelta

from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.models.repository import SqlUsageRepository
from jianti_domains.billing.periods import month_bounds
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose


async def test_period_total_respects_half_open_window_boundaries(seed, db_session) -> None:
    bundle = await seed.bundle()
    start, end = month_bounds(2026, 3)

    def _row(created_at: datetime, input_tokens: int) -> UsageRecord:
        return UsageRecord(
            tenant_id=bundle.tenant.id,
            scope=ModelProfileScope.PLATFORM,
            purpose=UsagePurpose.PAGE_EXTRACTION,
            provider="anthropic-messages",
            model="claude",
            input_tokens=input_tokens,
            created_at=created_at,
        )

    db_session.add_all(
        [
            _row(start - timedelta(microseconds=1), 999),  # 窗口之前——不该计入
            _row(start, 10),  # 窗口起点——计入
            _row(end - timedelta(microseconds=1), 20),  # 窗口终点前一刻——计入
            _row(end, 999),  # 窗口终点本身——半开区间不该计入
        ]
    )
    await db_session.flush()

    repo = SqlUsageRepository(db_session, bundle.tenant.id)
    used = await repo.period_total(bundle.tenant.id, start, end)

    assert used.input_tokens == 30  # 只有 10 + 20 计入，两条 999 都被半开边界排除在外


async def test_period_total_only_counts_platform_scope(seed, db_session) -> None:
    """07 §5.1："只对 scope='platform' 的调用计费计额"——tenant/personal scope 的调用

    即便发生在同一个租户、同一个时间窗口里，也不该计入配额用量。
    """
    bundle = await seed.bundle()
    start, end = month_bounds(2026, 3)
    mid = start + timedelta(days=1)

    for scope, tokens in (
        (ModelProfileScope.PLATFORM, 100),
        (ModelProfileScope.TENANT, 500),
        (ModelProfileScope.PERSONAL, 500),
    ):
        db_session.add(
            UsageRecord(
                tenant_id=bundle.tenant.id,
                scope=scope,
                purpose=UsagePurpose.PAGE_EXTRACTION,
                provider="anthropic-messages",
                model="claude",
                input_tokens=tokens,
                created_at=mid,
            )
        )
    await db_session.flush()

    repo = SqlUsageRepository(db_session, bundle.tenant.id)
    used = await repo.period_total(bundle.tenant.id, start, end)
    assert used.input_tokens == 100


async def test_period_total_deduplicates_pages_by_document_and_page_number(seed, db_session) -> None:
    """页数按 (document_id, page_number) 去重——同一页因重试写了两条 page_extraction

    记录，也只算一页，不能让重试把配额消耗算成两次。
    """
    bundle = await seed.bundle()
    start, end = month_bounds(2026, 3)
    mid = start + timedelta(hours=1)

    for _ in range(2):  # 模拟同一页重试了一次，写了两条用量记录
        db_session.add(
            UsageRecord(
                tenant_id=bundle.tenant.id,
                scope=ModelProfileScope.PLATFORM,
                purpose=UsagePurpose.PAGE_EXTRACTION,
                provider="anthropic-messages",
                model="claude",
                document_id=bundle.document.id,
                page_number=1,
                created_at=mid,
            )
        )
    # 另一页，应该单独计数。
    db_session.add(
        UsageRecord(
            tenant_id=bundle.tenant.id,
            scope=ModelProfileScope.PLATFORM,
            purpose=UsagePurpose.PAGE_EXTRACTION,
            provider="anthropic-messages",
            model="claude",
            document_id=bundle.document.id,
            page_number=2,
            created_at=mid,
        )
    )
    await db_session.flush()

    repo = SqlUsageRepository(db_session, bundle.tenant.id)
    used = await repo.period_total(bundle.tenant.id, start, end)
    assert used.pages == 2


async def test_period_total_counts_each_variation_generation_call_once(seed, db_session) -> None:
    bundle = await seed.bundle()
    start, end = month_bounds(2026, 3)
    mid = start + timedelta(hours=2)

    for _ in range(3):
        db_session.add(
            UsageRecord(
                tenant_id=bundle.tenant.id,
                scope=ModelProfileScope.PLATFORM,
                purpose=UsagePurpose.VARIATION_GENERATION,
                provider="anthropic-messages",
                model="claude",
                created_at=mid,
            )
        )
    await db_session.flush()

    repo = SqlUsageRepository(db_session, bundle.tenant.id)
    used = await repo.period_total(bundle.tenant.id, start, end)
    assert used.variations == 3
