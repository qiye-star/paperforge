"""模型配置解析：查候选（含 platform union）→ 纯选择规则 → 解密 → ``ResolvedModelProfile``。

对照 07 §3.1 的三级优先序，与旧实现 ``lib/model-profiles.ts::resolveModelProfile``。
"""

from __future__ import annotations

from uuid import UUID

from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.billing import ModelProfile, TenantSettings
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.secret_box import decrypt_secret
from jianti_core.errors import ModelKeyMissingError
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.billing.profiles import ProfileCandidate, select_profile
from jianti_domains.model_calls import ModelPrices, ModelProfileScope, ResolvedModelProfile


async def visible_profiles(session: AsyncSession, tenant_id: UUID) -> list[ModelProfile]:
    """本租户可见的全部 profile 行：本租户所有 scope + 平台租户的 platform scope 行。

    **不能走 ``TenantRepository`` 的默认单租户过滤**——07 执行记录记的裁决 (a)：
    `/models` 的可见集合是一个显式 union，不是简单的 ``tenant_id = :tenant``。
    """
    stmt = select(ModelProfile).where(
        (ModelProfile.tenant_id == tenant_id)
        | (
            (ModelProfile.tenant_id == PLATFORM_TENANT_ID)
            & (ModelProfile.scope == ModelProfileScope.PLATFORM)
        )
    )
    # 显式按创建先后排：不排序时 PostgreSQL 在一行被 UPDATE（测试连接、启停）后常把它挪到结果末尾，
    # 模型配置页的卡片就会换位置，老师接着点下一张的「测试连接」实际点到的是刚测过的那张。
    stmt = stmt.order_by(ModelProfile.created_at, ModelProfile.id)
    return list((await session.execute(stmt)).scalars().all())


async def tenant_default_profile_id(session: AsyncSession, tenant_id: UUID) -> UUID | None:
    """``tenant_settings.selected_model_profile_id``——07 §3.1 优先序的第二级。"""
    row = await session.get(TenantSettings, tenant_id)
    return row.selected_model_profile_id if row is not None else None


def resolved_profile_from_row(row: ModelProfile) -> ResolvedModelProfile:
    """把一条已经拿到手的 ``ModelProfile`` 行解密成 ``ResolvedModelProfile``。

    公开函数（不带下划线前缀）——``resolve_profile()`` 内部用它，
    ``jianti_api.routers.platform``（运营端点已经按 id 精确查到 row，不需要
    ``resolve_profile()`` 的三级优先序/租户可见性过滤那一整套）也直接复用它，
    避免同一段"解密 + 拼 ResolvedModelProfile"逻辑写两遍。
    """
    if not row.api_key_ciphertext or not row.api_key_iv:
        raise ModelKeyMissingError()
    config = load_model_gateway_config()
    try:
        api_key = decrypt_secret(row.api_key_ciphertext, row.api_key_iv, config)
    except Exception as exc:
        # 解密失败（密钥被篡改，或 MODEL_KEY_ENCRYPTION_SECRET 被轮换但没有重新加密存量
        # 密文）在用户看来和"这条配置缺 Key"是同一种可操作结论：重新填一遍 API Key。
        # 不新造一个异常类去区分"缺失"与"损坏"——两者的补救动作完全相同。
        raise ModelKeyMissingError() from exc
    return ResolvedModelProfile(
        profile_id=row.id,
        display_name=row.display_name,
        protocol=row.provider,
        scope=row.scope,
        base_url=row.base_url,
        model=row.model,
        api_key=SecretStr(api_key),
        timeout_seconds=row.timeout_ms / 1000,
        is_multimodal=row.is_multimodal,
        prices=ModelPrices(
            input_per_million=row.input_price_per_million,
            output_per_million=row.output_price_per_million,
            cached_input_per_million=row.cached_input_price_per_million,
            cached_output_per_million=row.cached_output_price_per_million,
        ),
    )


async def resolve_profile(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    requested_id: UUID | None = None,
    requires_vision: bool = False,
    personal_fallback_owner_id: UUID | None = None,
) -> ResolvedModelProfile:
    """07 §3.1：请求显式指定 → 租户默认设置 → 平台池默认，然后解密。

    ``select_profile()``（纯函数，``jianti_domains.billing.profiles``）负责三级优先序
    与"存在但停用/不支持图片"这几种拒绝理由；这里只负责把 ORM 行翻译成
    ``ProfileCandidate``、把选中结果翻回完整行、解密。

    ``personal_fallback_owner_id``：替谁发起的调用（批改 worker 传布置作业的老师）。全校默认之后、平台池
    之前，用这个人自己的个人配置兜底（13 阶段：只配了个人模型的学校，批改之前永远找不到模型）。
    """
    rows = await visible_profiles(session, tenant_id)
    candidates = [
        ProfileCandidate(
            id=row.id,
            scope=row.scope,
            enabled=row.enabled,
            is_multimodal=row.is_multimodal,
            owner_id=row.created_by,
            is_default=row.is_default,
        )
        for row in rows
    ]
    default_id = await tenant_default_profile_id(session, tenant_id)
    chosen = select_profile(
        candidates,
        requested_id=requested_id,
        tenant_default_id=default_id,
        requires_vision=requires_vision,
        personal_fallback_owner_id=personal_fallback_owner_id,
    )
    row = next(r for r in rows if r.id == chosen.id)
    return resolved_profile_from_row(row)
