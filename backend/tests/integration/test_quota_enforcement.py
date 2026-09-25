"""配额拦截的端到端黄金测试，打真实 PostgreSQL。07 §5 验收要点：day + month 两行

同时存在时都要检查；超限**在调用模型之前**拦截（用假网关的调用次数为 0 来证明）；
``warn`` 模式记录但不拦截。
"""

from __future__ import annotations

from uuid import uuid4

import pytest
from pydantic import SecretStr
from sqlalchemy import delete as sa_delete

from jianti_adapters.db.models.billing import TenantQuota, UsageRecord
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.repository import SqlQuotaRepository, SqlUsageRepository
from jianti_core.errors import QuotaExceededError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.billing.quota import QuotaOnExceed, QuotaPeriod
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
from jianti_domains.ports import ModelDelta


def _profile(scope: ModelProfileScope = ModelProfileScope.PLATFORM) -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=ModelProtocol.ANTHROPIC_MESSAGES,
        scope=scope,
        base_url="https://api.example.test/v1",
        model="claude",
        api_key=SecretStr("sk-test"),
        timeout_seconds=90.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _request(
    *, page_count: int = 1, scope: ModelProfileScope = ModelProfileScope.PLATFORM
) -> ModelCallRequest:
    return ModelCallRequest(
        profile=_profile(scope),
        system="系统提示",
        text="用户输入",
        meter=UsageContext(purpose=UsagePurpose.PAGE_EXTRACTION, page_count=page_count),
    )


async def test_month_quota_blocks_before_the_model_is_called(seed, db_session) -> None:
    bundle = await seed.bundle()
    db_session.add(
        TenantQuota(
            tenant_id=bundle.tenant.id,
            period=QuotaPeriod.MONTH,
            max_pages=10,
            max_input_tokens=None,
            max_output_tokens=None,
            max_variations=None,
            reset_at=now(),
            on_exceed=QuotaOnExceed.BLOCK,
        )
    )
    # 本月已用 10 页——再来 1 页就超限。
    for page in range(1, 11):
        db_session.add(
            UsageRecord(
                tenant_id=bundle.tenant.id,
                scope=ModelProfileScope.PLATFORM,
                purpose=UsagePurpose.PAGE_EXTRACTION,
                provider="anthropic-messages",
                model="claude",
                document_id=bundle.document.id,
                page_number=page,
                created_at=now(),
            )
        )
    await db_session.flush()

    inner = ScriptedModel(deltas=[ModelDelta(text="不该被调用"), ModelDelta(done=True, usage=TokenUsage())])
    ctx = TenantContext(tenant_id=bundle.tenant.id, role=Role.TEACHER, user_id=uuid4())
    metered = MeteredModel(
        inner,
        quota=SqlQuotaRepository(db_session),
        sink=SqlUsageRepository(db_session, bundle.tenant.id),
        ctx=ctx,
    )

    with pytest.raises(QuotaExceededError) as caught:
        await metered.complete(_request(page_count=1))

    assert caught.value.code == "quota_exceeded"
    # 关键断言：假网关一次都没被调用——配额检查确实发生在调用模型之前，不是调完才发现。
    assert len(inner.calls) == 0


async def test_day_and_month_rows_are_both_checked(seed, db_session) -> None:
    """``UNIQUE(tenant_id, period)`` 允许同一租户同时有 day 与 month 两行；即便月配额

    远没用完，日配额单独超限也该拦截。
    """
    bundle = await seed.bundle()
    db_session.add_all(
        [
            TenantQuota(
                tenant_id=bundle.tenant.id,
                period=QuotaPeriod.MONTH,
                max_pages=10_000,  # 月配额很宽松
                max_input_tokens=None,
                max_output_tokens=None,
                max_variations=None,
                reset_at=now(),
                on_exceed=QuotaOnExceed.BLOCK,
            ),
            TenantQuota(
                tenant_id=bundle.tenant.id,
                period=QuotaPeriod.DAY,
                max_pages=5,  # 日配额很紧
                max_input_tokens=None,
                max_output_tokens=None,
                max_variations=None,
                reset_at=now(),
                on_exceed=QuotaOnExceed.BLOCK,
            ),
        ]
    )
    for page in range(1, 6):
        db_session.add(
            UsageRecord(
                tenant_id=bundle.tenant.id,
                scope=ModelProfileScope.PLATFORM,
                purpose=UsagePurpose.PAGE_EXTRACTION,
                provider="anthropic-messages",
                model="claude",
                document_id=bundle.document.id,
                page_number=page,
                created_at=now(),
            )
        )
    await db_session.flush()

    inner = ScriptedModel(deltas=[ModelDelta(done=True, usage=TokenUsage())])
    ctx = TenantContext(tenant_id=bundle.tenant.id, role=Role.TEACHER, user_id=uuid4())
    metered = MeteredModel(
        inner,
        quota=SqlQuotaRepository(db_session),
        sink=SqlUsageRepository(db_session, bundle.tenant.id),
        ctx=ctx,
    )

    with pytest.raises(QuotaExceededError):
        await metered.complete(_request(page_count=1))
    assert len(inner.calls) == 0


async def test_warn_mode_does_not_block_but_still_calls_the_model(seed, db_session) -> None:
    bundle = await seed.bundle()
    db_session.add(
        TenantQuota(
            tenant_id=bundle.tenant.id,
            period=QuotaPeriod.MONTH,
            max_pages=1,
            max_input_tokens=None,
            max_output_tokens=None,
            max_variations=None,
            reset_at=now(),
            on_exceed=QuotaOnExceed.WARN,
        )
    )
    db_session.add(
        UsageRecord(
            tenant_id=bundle.tenant.id,
            scope=ModelProfileScope.PLATFORM,
            purpose=UsagePurpose.PAGE_EXTRACTION,
            provider="anthropic-messages",
            model="claude",
            document_id=bundle.document.id,
            page_number=1,
            created_at=now(),
        )
    )
    await db_session.flush()

    inner = ScriptedModel(deltas=[ModelDelta(text="ok"), ModelDelta(done=True, usage=TokenUsage())])
    ctx = TenantContext(tenant_id=bundle.tenant.id, role=Role.TEACHER, user_id=uuid4())
    metered = MeteredModel(
        inner,
        quota=SqlQuotaRepository(db_session),
        sink=SqlUsageRepository(db_session, bundle.tenant.id),
        ctx=ctx,
    )

    deltas = [d async for d in metered.stream(_request(page_count=1))]

    # warn 模式：已经超限（已用 1 页 + 本次 1 页 > 上限 1），但不拦截——模型确实被调用了。
    assert len(inner.calls) == 1
    assert deltas[-1].done is True


async def test_tenant_scope_calls_never_consume_platform_quota(seed, db_session) -> None:
    """自带 Key（tenant/personal scope）的调用不占平台配额——即便配额已经用满，

    这类调用也不该被拦截，且完全不产生配额检查的查询开销（`ensure_quota` 第一行短路）。
    """
    bundle = await seed.bundle()
    db_session.add(
        TenantQuota(
            tenant_id=bundle.tenant.id,
            period=QuotaPeriod.MONTH,
            max_pages=0,  # 配额已经是 0，platform scope 调用一定会被拦
            max_input_tokens=None,
            max_output_tokens=None,
            max_variations=None,
            reset_at=now(),
            on_exceed=QuotaOnExceed.BLOCK,
        )
    )
    await db_session.flush()

    inner = ScriptedModel(deltas=[ModelDelta(text="ok"), ModelDelta(done=True, usage=TokenUsage())])
    ctx = TenantContext(tenant_id=bundle.tenant.id, role=Role.TEACHER, user_id=uuid4())
    metered = MeteredModel(
        inner,
        quota=SqlQuotaRepository(db_session),
        sink=SqlUsageRepository(db_session, bundle.tenant.id),
        ctx=ctx,
    )

    deltas = [
        d async for d in metered.stream(_request(page_count=1, scope=ModelProfileScope.PERSONAL))
    ]
    assert len(inner.calls) == 1
    assert deltas[-1].done is True


async def test_connection_test_purpose_bypasses_quota_and_writes_usage(
    db_session, pg_dsn, monkeypatch
) -> None:
    """连接测试确实写用量，且不被配额拦截。

    ``SqlUsageRepository.insert()`` 故意不借用请求级 session（见该类的说明），改开
    ``jianti_adapters.db.session.session_scope()`` 自己的独立事务——绑定的是
    ``jianti_core.config.settings.database_url`` 指向的引擎，与这个测试的 ``db_session``
    （绑定在外层事务 + SAVEPOINT 上，从不真正 COMMIT，见 conftest 的隔离方案）是两个
    完全不同的连接。这意味着 ``seed.bundle()`` 建的租户/用户对 ``insert()`` 的那条独立
    连接是**不可见**的（Postgres 事务隔离：一个连接看不到另一个连接尚未提交的行）——
    租户用 ``PLATFORM_TENANT_ID``（迁移 0003 已提交的真实行）绕开；用户没有类似的
    现成常量，改为在同一条独立连接上先真实插入并提交一个 user，用完再删。验证同理
    不能用 ``db_session`` 查（它也看不到独立连接提交的行），改用同一个（已指向
    ``pg_dsn``）引擎另开 ``session_scope()`` 去查，查完顺手把 user 和用量行都清理掉。
    """
    from jianti_adapters.db.engine import get_engine
    from jianti_adapters.db.models.identity import User
    from jianti_adapters.db.session import session_scope
    from jianti_core.config import settings
    from jianti_core.types import PLATFORM_TENANT_ID

    monkeypatch.setattr(settings, "database_url", pg_dsn)
    get_engine.cache_clear()

    try:
        async with session_scope() as setup_session:
            prober = User(
                casdoor_id=f"probe-{uuid4()}",
                display_name="连接测试探针用户",
                pool="ops",
                status="active",
            )
            setup_session.add(prober)
            await setup_session.flush()
            prober_id = prober.id

        # 用非空 usage——连接测试是一次真实花钱的调用，验证"配额不拦截"与"用量确实
        # 落库"这两件事需要 record_usage_safe 真的执行 insert（它会跳过全零用量）。
        inner = ScriptedModel(
            deltas=[ModelDelta(text="ok"), ModelDelta(done=True, usage=TokenUsage(input_tokens=50))]
        )
        ctx = TenantContext(tenant_id=PLATFORM_TENANT_ID, role=Role.PLATFORM_ADMIN, user_id=prober_id)
        # quota/sink 这里传请求级 db_session 只是满足构造签名——CONNECTION_TEST 用途在
        # ensure_quota 里第二行就短路返回，quota.current()/sink.period_total() 都不会被调用。
        metered = MeteredModel(
            inner,
            quota=SqlQuotaRepository(db_session),
            sink=SqlUsageRepository(db_session, PLATFORM_TENANT_ID),
            ctx=ctx,
        )
        request = ModelCallRequest(
            profile=_profile(ModelProfileScope.PLATFORM),
            system="probe",
            text="probe",
            meter=UsageContext(purpose=UsagePurpose.CONNECTION_TEST),
        )

        deltas = [d async for d in metered.stream(request)]

        assert len(inner.calls) == 1
        assert deltas[-1].done is True

        async with session_scope() as verify_session:
            row = (
                await verify_session.execute(
                    UsageRecord.__table__.select().where(
                        UsageRecord.tenant_id == PLATFORM_TENANT_ID,
                        UsageRecord.purpose == UsagePurpose.CONNECTION_TEST,
                    )
                )
            ).first()
            assert row is not None
            assert row.input_tokens == 50
            await verify_session.execute(sa_delete(UsageRecord).where(UsageRecord.id == row.id))
            await verify_session.execute(sa_delete(User).where(User.id == prober_id))
    finally:
        get_engine.cache_clear()  # 不让这条测试的引擎缓存漏到后面的测试里
