"""identity 领域向外声明的接口。adapters 实现，jianti_api 的依赖注入装配。

为什么成员关系要走 Port 而不是让 ``jianti_api.deps`` 直接拿 ``AsyncSession`` 查表：
``current_tenant`` 是整个租户隔离的闸门（docs/rebuild/05 §3.3），它必须能在
``tests/api/`` 里**断网**测到——「A 租户的 token 带 B 租户的 X-Tenant-Id 要返回 404」
这条验收如果只能靠真库跑，实际上就没人会跑。有了 Port，测试塞一个内存实现即可。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Protocol
from uuid import UUID

from jianti_core.types import Role


@dataclass(frozen=True, slots=True)
class Membership:
    """一个用户在一个租户里的身份。

    带上 ``tenant_name`` 是因为登录响应要返回 ``tenants[]`` 给前端渲染空间切换器
    （docs/rebuild/05 §3.2「一个教师可能兼任多校」），只给 id 的话前端还得再查一次。
    """

    tenant_id: UUID
    tenant_name: str
    role: Role


class MembershipPort(Protocol):
    """读取用户的租户成员关系。**只读**——建立成员关系是 14 阶段（邀请/名单导入）的事。"""

    async def list_for_user(self, user_id: UUID) -> Sequence[Membership]:
        """返回该用户全部**有效**（status='active'）的成员关系。

        顺序必须是稳定的（按租户名或创建时间），因为不传 ``X-Tenant-Id`` 时取第一个，
        顺序漂移会让同一个用户每次请求落到不同租户——那是最难查的一类 bug。
        """
        ...


@dataclass(frozen=True, slots=True)
class CasdoorUserRef:
    """Casdoor 用户的引用。``casdoor_id`` 即其 token 的 ``sub``（= 本地 ``users.casdoor_id``）。"""

    casdoor_id: str
    username: str


class CasdoorAdminPort(Protocol):
    """Casdoor 管理 API 的最小面（阶段 14 A4）。零 IO 声明，由 adapters 实现。

    ``organization`` 由调用方传入（业务池 ``settings.casdoor_org_biz``），端口自己不猜——
    这样运营池/业务池的隔离（Casdoor 两个池）不会因为端口内部的默认值被悄悄绕开。
    失败一律抛类型化的 ``CasdoorAdminError``/``CasdoorAdminUnavailableError``。
    """

    async def create_user(
        self,
        *,
        organization: str,
        username: str,
        display_name: str,
        email: str,
        password: str,
    ) -> CasdoorUserRef: ...

    async def find_user_by_email(self, organization: str, email: str) -> CasdoorUserRef | None: ...

    async def set_forbidden(self, organization: str, username: str, forbidden: bool) -> None: ...

    async def find_user_by_id(self, organization: str, casdoor_id: str) -> CasdoorUserRef | None:
        """按 Casdoor 用户 id（token 的 ``sub`` = ``users.casdoor_id``）查用户。"""
        ...

    async def find_user_by_username(self, organization: str, username: str) -> CasdoorUserRef | None:
        """按 Casdoor 用户名（登录名）查用户；该组织里没有这个用户名 → ``None``。"""
        ...

    async def update_user(
        self, *, organization: str, username: str, email: str | None = None, display_name: str | None = None
    ) -> None:
        """改 Casdoor 里的邮箱 / 显示名；为 ``None`` 的字段保持不变。用户不存在 → ``CasdoorAdminError``。"""
        ...

    async def set_password(self, *, organization: str, username: str, new_password: str) -> None:
        """管理员直接设置新密码（无需旧密码）。"""
        ...

    async def change_password(
        self, *, organization: str, username: str, current_password: str, new_password: str
    ) -> None:
        """用户自己改密码：账号服务核对 ``current_password``，不对 → ``InvalidCurrentPasswordError``。"""
        ...
