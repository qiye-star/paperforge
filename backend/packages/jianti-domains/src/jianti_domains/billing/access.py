"""模型配置/用量的细粒度（``◐``）访问规则。

粗粒度门（``can(role, Action.MODEL_KEY_CONFIGURE)`` / ``Action.USAGE_VIEW``）在
``jianti_api.deps.require()`` 那一层已经拦过一次——那一层只回答"这个角色够不够格碰这类
资源"，○ 直接 404。本模块回答的是下一层"够格之后，具体这一条/这一批资源里哪些他能碰"，
对应 ``jianti_domains.identity.policy`` 矩阵里 ``MODEL_KEY_CONFIGURE``/``USAGE_VIEW`` 两行
标记 ``◐`` 的格子（学校管理员 ``●`` 校级、教师 ``◐`` 个人级；``USAGE_VIEW`` 同理）。

**本模块不 import ``jianti_domains.identity``**——``domain-isolation`` 契约禁止六个领域
互相 import，而粗粒度的 ``Action``/``can()``/``needs_resource_check()`` 恰好属于
``identity`` 域。这里只需要 ``jianti_core.types`` 的 ``Role``/``TenantContext``，
足以表达"这个角色、这个用户，面对这一条资源"的判断，不需要重新认识 ``Action``。
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from jianti_core.types import Role, TenantContext
from jianti_domains.model_calls import ModelProfileScope


@dataclass(frozen=True, slots=True)
class ProfileOwnership:
    """一条 ``model_profiles`` 行里，权限判定用得上的那几列——调用方（

    ``jianti_adapters.models.registry``）把 ORM 行翻译成这个 dataclass 再传进来，
    与 ``storage_keys.parse_key()`` 产出 dataclass、``jianti_api.files_acl`` 消费它的
    分工完全一样：本模块不碰 SQLAlchemy。
    """

    tenant_id: UUID
    scope: ModelProfileScope
    created_by: UUID | None


def can_view_profile(ctx: TenantContext, profile: ProfileOwnership) -> bool:
    """能不能在列表/详情里看到这条 profile（含掩码信息，不含明文 Key）。

    platform scope 全员可见（只读）；tenant scope 本租户内全员可见；personal scope
    仅创建者本人可见。跨租户的情形——``profile.tenant_id`` 既不是调用者的租户也不是
    平台租户——调用方在查询阶段就该已经把这类行滤掉（走 404 而不是这里判 False），
    这个函数不做租户匹配，只做"同租户内，这条 personal 行是不是我的"这一层判断。
    """
    if profile.scope is not ModelProfileScope.PERSONAL:
        return True
    return profile.created_by == ctx.user_id


def can_manage_profile(ctx: TenantContext, profile: ProfileOwnership) -> bool:
    """能不能改/删/测试这条 profile（``MODEL_KEY_CONFIGURE`` 通过粗粒度门之后的细粒度判断）。

    | 角色 | platform scope | tenant scope | 自己的 personal | 别人的 personal |
    |---|---|---|---|---|
    | 学校管理员（``●`` 校级） | 否 | 是 | 是 | **否** |
    | 教师（``◐`` 个人级） | 否 | 否 | 是 | 否 |

    **校管不能管别人的 personal 行**：那一行装的是那位教师自己的 API Key，
    ``docs/rebuild/01`` §3.3 给校管的注释是"● **校级**"，不是"全校所有个人配置"。
    platform scope 的配置一律走 ``/platform/model-profiles``（运营专用），这里统一拒绝，
    不区分角色——业务池的任何角色都不该在这条路径上碰平台池配置。
    """
    if profile.scope is ModelProfileScope.PLATFORM:
        return False
    if ctx.role is Role.SCHOOL_ADMIN:
        return profile.scope is ModelProfileScope.TENANT or profile.created_by == ctx.user_id
    if ctx.role is Role.TEACHER:
        return profile.scope is ModelProfileScope.PERSONAL and profile.created_by == ctx.user_id
    return False


#: 全校默认只能落在这两种 scope 上——个人配置装的是某位教师自己的 Key，不能被全校共用。
TENANT_DEFAULT_SCOPES: frozenset[ModelProfileScope] = frozenset(
    {ModelProfileScope.TENANT, ModelProfileScope.PLATFORM}
)


def can_set_tenant_default(ctx: TenantContext) -> bool:
    """``PUT /models/default`` 改的是全校生效的设置，只有学校管理员能改（docs/rebuild/10c §2.4）。"""
    return ctx.role is Role.SCHOOL_ADMIN


def can_be_tenant_default(profile: ProfileOwnership) -> bool:
    return profile.scope in TENANT_DEFAULT_SCOPES


def allowed_scopes_for_create(role: Role) -> frozenset[ModelProfileScope]:
    """创建 profile 时，这个角色能选哪些 scope。platform scope 不在此列——那是

    ``/platform/model-profiles`` 专用的创建路径，业务池的创建端点直接拒绝该取值。
    """
    if role is Role.SCHOOL_ADMIN:
        return frozenset({ModelProfileScope.TENANT, ModelProfileScope.PERSONAL})
    if role is Role.TEACHER:
        return frozenset({ModelProfileScope.PERSONAL})
    return frozenset()


@dataclass(frozen=True, slots=True)
class UsageVisibility:
    """一次 ``/usage`` 查询该不该按 ``user_id`` 过滤。``user_id is None`` 表示不过滤

    （看得到整租户）——校管落在这一支；教师落在带 ``user_id`` 的那一支。
    """

    user_id: UUID | None


def usage_visibility(ctx: TenantContext) -> UsageVisibility:
    """``USAGE_VIEW`` 矩阵格的细粒度落地：平台运营/学校管理员 ``●``（全平台/全租户），

    教师 ``◐``（仅自己）。``GET /usage/quota`` 是一个记录在案的**例外**：配额本身是
    租户级事实（本校本月页数用了多少），教师被 ``quota_exceeded`` 拦下时必须能看到这个
    聚合数字才知道找谁——那个端点不调用本函数，直接展示租户级配额状态，不区分角色。
    """
    if ctx.role is Role.TEACHER:
        return UsageVisibility(user_id=ctx.user_id)
    return UsageVisibility(user_id=None)
