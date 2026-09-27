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


def select_profile(
    candidates: list[ProfileCandidate],
    *,
    requested_id: UUID | None,
    tenant_default_id: UUID | None,
    requires_vision: bool = False,
) -> ProfileCandidate:
    """07 §3.1 的三级优先序。

    **"平台池默认"没有专门的 ``is_default`` 列**——``model_profiles`` 表没有这个概念，
    只有 ``tenant_settings.selected_model_profile_id`` 承载"租户默认"。这里的简化处理是
    "候选集合里第一个满足条件的 platform scope 行"；实践中运营通常每种用途只维护一条启用的
    platform 配置，这条简化在那种情况下就是唯一解。真正需要多条平台配置竞争"谁是默认"时，
    07 阶段没有交付这个能力，留给 14 阶段按需补一个专门的标记列。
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

    for candidate in eligible:
        if candidate.scope is ModelProfileScope.PLATFORM:
            return candidate

    raise ModelNotConfiguredError()


def mask_secret(value: str) -> str:
    """旧实现 ``maskSecret`` 的直接移植：短密钥全遮，长密钥保留首 3 尾 4。"""
    if len(value) <= 8:
        return "••••••••"
    return value[:3] + "••••••" + value[-4:]
