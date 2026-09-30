"""模型配置的**选择规则**：请求显式指定 → 租户默认设置 → 平台池默认（07 §3.1）。

纯逻辑——候选集合、租户默认 id 都由调用方（``jianti_adapters.models.registry``）查库后
传进来，这里只负责在给定的候选集合里挑一个。API Key 的掩码函数（``mask_secret``）也放在
这里，对照 `lib/secret-box.ts::maskSecret` 移植。
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from jianti_core.errors import ModelNotConfiguredError, ModelProfileDisabledError
from jianti_domains.model_calls import ModelProfileScope


@dataclass(frozen=True, slots=True)
class ProfileCandidate:
    """选择算法需要的最小字段集合——不是 ``ResolvedModelProfile``（后者还要有解密后的

    API Key、单价等，那是选中之后才做的事，属于 ``jianti_adapters.models.registry`` 的
    下一步）。调用方传入的候选集合应当已经按租户可见性过滤好（本租户 + 平台租户的
    platform scope 行），这个函数不做租户匹配。
    """

    id: UUID
    scope: ModelProfileScope
    enabled: bool
    is_multimodal: bool
    #: 个人配置的主人（``model_profiles.created_by``）。只有 ``personal_fallback_owner_id`` 兜底时才看它。
    owner_id: UUID | None = None
    #: 平台默认标记（阶段 14 R6：``model_profiles.is_default``，全库至多一条 platform 行为真）。
    is_default: bool = False


def select_profile(
    candidates: list[ProfileCandidate],
    *,
    requested_id: UUID | None,
    tenant_default_id: UUID | None,
    requires_vision: bool = False,
    personal_fallback_owner_id: UUID | None = None,
) -> ProfileCandidate:
    """07 §3.1 的三级优先序。

    "平台池默认"：候选里 ``is_default`` 且启用（且满足视觉要求）的 platform 行优先；没有默认（或默认
    被停用/不满足视觉要求）时退回"候选集合里第一个满足条件的 platform 行"（阶段 14 B3）。
    """
    by_id = {c.id: c for c in candidates}

    if requested_id is not None:
        candidate = by_id.get(requested_id)
        if candidate is None:
            raise ModelNotConfiguredError()
        if not candidate.enabled:
            raise ModelProfileDisabledError()
        if requires_vision and not candidate.is_multimodal:
            raise ModelNotConfiguredError("所选模型不支持图片输入")
        return candidate

    eligible = [c for c in candidates if c.enabled and (not requires_vision or c.is_multimodal)]
    eligible_by_id = {c.id: c for c in eligible}

    default = eligible_by_id.get(tenant_default_id) if tenant_default_id is not None else None
    # 10c 之前教师能把全校默认指向自己的个人配置，存量数据里可能还有这种行——忽略它。
    if default is not None and default.scope is not ModelProfileScope.PERSONAL:
        return default

    # 13 阶段真实栈验收：批改由 worker 发起、没有「当前用户选的模型」，而很多学校的老师只配了自己的
    # 个人模型（自带 Key）——此前这里直接跳到平台池，找不到就 model_not_configured。调用方给出「替谁
    # 发起的」（布置作业的老师）时，用这个人自己的个人配置兜底；别人的个人配置永远不会被选中。
    # 顺序：全校默认（上面）> 本人个人配置 > 平台池。
    # 多条时取候选列表里的第一条（visible_profiles 按建立先后排）。
    if personal_fallback_owner_id is not None:
        for candidate in eligible:
            is_mine = candidate.owner_id == personal_fallback_owner_id
            if candidate.scope is ModelProfileScope.PERSONAL and is_mine:
                return candidate

    platform_rows = [c for c in eligible if c.scope is ModelProfileScope.PLATFORM]
    for candidate in platform_rows:
        if candidate.is_default:
            return candidate
    if platform_rows:
        return platform_rows[0]

    raise ModelNotConfiguredError()


def mask_secret(value: str) -> str:
    """旧实现 ``maskSecret`` 的直接移植：短密钥全遮，长密钥保留首 3 尾 4。"""
    if len(value) <= 8:
        return "••••••••"
    return value[:3] + "••••••" + value[-4:]
