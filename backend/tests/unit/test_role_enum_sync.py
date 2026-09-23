"""``jianti_core.types.Role`` 与 ``jianti_adapters.db.enums.MembershipRole`` 的同步锁。

两个枚举**故意不是同一个**：

- ``MembershipRole`` 是 ``tenant_members.role`` 这一列的取值，只有三个。运营用户不属于任何
  租户、没有成员行，所以 ``platform_admin`` 不可能出现在这张表里（见 models/identity.py 的注释）。
- ``Role`` 是权限判定用的角色，必须包含 ``platform_admin``，否则运营端点无从表达。

而 ``Role`` 又不能定义在 ``jianti_domains.identity`` 里——import-linter 的 domain-isolation 契约
禁止六个领域互相 import，teaching 将来判断「仅任教班级」时也要认识 Role。所以它在
``jianti_core.types``，与 ``PLATFORM_TENANT_ID`` 同一个「常量分居两处、靠测试锁死」的模式。

这条测试要拦的是：将来有人往 ``MembershipRole`` 加一个角色（比如 ``head_teacher``），
却忘了同步 ``Role`` 和权限矩阵——那个角色会静默落进 ``decide()`` 的默认 DENY 分支，
表现为「新角色什么都干不了」而不是一个明确的错误。
"""

from __future__ import annotations

from jianti_adapters.db.enums import MembershipRole
from jianti_core.types import Role
from jianti_domains.identity.policy import Action, Decision, decide


def test_role_is_membership_role_plus_platform_admin() -> None:
    assert {r.value for r in MembershipRole} | {"platform_admin"} == {r.value for r in Role}


def test_every_membership_role_is_a_valid_role() -> None:
    """数据库里读出来的 role 字符串必须能直接喂给 Role()，中间不需要翻译表。"""
    for member_role in MembershipRole:
        assert Role(member_role.value).value == member_role.value


def test_platform_admin_is_not_a_membership_role() -> None:
    """反向约束：``platform_admin`` 绝不能成为 tenant_members 的合法取值。

    一旦它能写进成员表，运营账号就可以通过「把自己加进某租户」的路径拿到租户内权限，
    docs/rebuild/00-ROADMAP.md 的风险 R2（双认证域隔离）就被从数据层绕过去了。
    """
    assert "platform_admin" not in {r.value for r in MembershipRole}


def test_every_role_has_at_least_one_permitted_action() -> None:
    """四个角色都必须在矩阵里被显式登记过，不能靠默认 DENY 兜底。

    判据：每个角色至少有一格不是 DENY。全 DENY 说明这个角色压根没进矩阵——
    新增角色时最容易漏的就是这一步，而漏了的表现是「登录成功但什么都点不动」，
    很难从现象倒推到原因。
    """
    for role in Role:
        permitted = [action for action in Action if decide(role, action) is not Decision.DENY]
        assert permitted, f"{role.value} 在权限矩阵里一格都没放行，多半是漏登记了"
