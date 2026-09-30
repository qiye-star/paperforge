"""锁住"哪些 Action 只有平台运营能碰"这个集合——运营端点（``/platform/*``）的闸门是

router 级的 ``require_ops``，不是 ``require(Action.X)``：``require()`` 的依赖链经过
``current_tenant``，而运营账号没有 ``tenant_members`` 行，会先撞上 403「账号尚未加入任何
空间」，把本该是 404 的语义弄错（``jianti_api/deps.py`` 已在其 docstring 里正面解释）。
又因为 ``TenantContext.role`` 永远取自 ``MembershipRole``（没有 ``platform_admin``），
这七个 Action 在任何走 ``require()`` 的租户域端点上都**结构上不可达**——本测试把这个
不变量钉死，07 阶段没有新增任何 Action；14 阶段新增的
``PRESET_MANAGE`` / ``PLATFORM_USER_MANAGE`` 同属此集合。
"""

from __future__ import annotations

from jianti_core.types import Role
from jianti_domains.identity.policy import Action, Decision, can, decide

_BUSINESS_ROLES = (Role.SCHOOL_ADMIN, Role.TEACHER, Role.STUDENT)

#: 逐个从矩阵里核对过的、平台运营专属（其余三个业务角色全部 DENY）的 Action 集合。
OPS_ONLY_ACTIONS = frozenset(
    {
        Action.PUBLIC_BANK_MANAGE,
        Action.TENANT_MANAGE,
        Action.MODEL_POOL_MANAGE,
        Action.QUOTA_MANAGE,
        Action.SYSTEM_HEALTH_VIEW,
        Action.PRESET_MANAGE,
        Action.PLATFORM_USER_MANAGE,
    }
)


def test_ops_only_action_set_is_exactly_these_seven() -> None:
    """从矩阵本身推导一遍，与手写的 ``OPS_ONLY_ACTIONS`` 比对——矩阵改了这条测试就会红，

    不需要每次手动同步第二份清单。
    """
    derived = {
        action
        for action in Action
        if decide(Role.PLATFORM_ADMIN, action) is Decision.ALLOW
        and all(decide(role, action) is Decision.DENY for role in _BUSINESS_ROLES)
    }
    assert derived == OPS_ONLY_ACTIONS


def test_ops_only_actions_are_unreachable_for_every_business_role() -> None:
    """这七个 Action 的唯一执行点是 ``require_ops``（router 级），不是 ``require()``——

    对三个业务角色而言，``can()`` 恒为 False，``require(action)`` 恒 404。
    """
    for action in OPS_ONLY_ACTIONS:
        for role in _BUSINESS_ROLES:
            assert can(role, action) is False, f"{role}/{action} 不该被放行"


def test_model_pool_manage_and_quota_manage_are_in_the_ops_only_set() -> None:
    """07 阶段直接相关的两个 Action：显式钉住，别的测试改了 OPS_ONLY_ACTIONS 也不会漏。"""
    assert Action.MODEL_POOL_MANAGE in OPS_ONLY_ACTIONS
    assert Action.QUOTA_MANAGE in OPS_ONLY_ACTIONS


def test_model_key_configure_and_usage_view_are_not_ops_only() -> None:
    """反例：这两个 07 相关的 Action 校管/教师都够得着（◐ 或 ●），不属于运营专属集合——

    它们的路由闸门是普通的 ``require()``，不是 ``require_ops``。
    """
    assert Action.MODEL_KEY_CONFIGURE not in OPS_ONLY_ACTIONS
    assert Action.USAGE_VIEW not in OPS_ONLY_ACTIONS
