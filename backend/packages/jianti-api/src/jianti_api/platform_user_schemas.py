"""``/platform/users`` 的请求/响应模型（阶段 14 B2）。响应里绝不出现令牌或密钥。"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel


class PlatformUserListParams(PageParams):
    q: str | None = None
    tenant_id: UUID | None = None
    pool: UserPool | None = None
    status: UserStatus | None = None


class PlatformUserMembershipOut(CamelModel):
    tenant_id: UUID
    tenant_name: str
    role: MembershipRole
    status: MembershipStatus


class PlatformUserOut(CamelModel):
    id: UUID
    casdoor_id: str
    email: str | None
    display_name: str
    pool: UserPool
    status: UserStatus
    created_at: datetime
    memberships: list[PlatformUserMembershipOut]


class PlatformUserStatusOut(CamelModel):
    id: UUID
    status: UserStatus
    #: Casdoor 侧 ``isForbidden`` 是否已同步；未配置管理凭据或调用失败时为 False（本地状态已生效）。
    casdoor_synced: bool
