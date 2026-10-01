"""``/platform/tenants*`` 的请求/响应模型（阶段 14 B1）。"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field, field_validator, model_validator

from jianti_adapters.db.enums import TenantStatus
from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel

CreatableTenantKind = Literal["school", "personal"]
TenantListKind = Literal["school", "personal"]


class TenantListParams(PageParams):
    """租户列表的全部 query 参数（分页参数必须与筛选参数同处一个模型，见 ``pagination`` 模块说明）。"""

    q: str | None = Field(None, max_length=100)
    status: TenantStatus | None = None
    kind: TenantListKind | None = None
    include_deleted: bool = False


class TenantAdminOut(CamelModel):
    """运营看到的一行租户。``user_count`` = 有效成员数；``month_usage_cost_cny`` 只算本计费月
    （Asia/Shanghai）平台池调用的已定价成本，没有任何已定价用量时为 ``None``。
    """

    id: UUID
    name: str
    kind: str
    status: str
    created_at: datetime
    deleted_at: datetime | None
    user_count: int
    question_count: int
    paper_count: int
    month_usage_cost_cny: Decimal | None


class TenantCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    kind: CreatableTenantKind
    name: str = Field(min_length=1, max_length=100)
    admin_email: str = Field(min_length=3, max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("名称不能为空")
        return stripped


class TenantUpdateIn(CamelModel):
    """改租户：名称、学校 / 个人模式，两项都可选，至少给一项。"""

    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=100)
    kind: CreatableTenantKind | None = None

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("名称不能为空")
        return stripped

    @model_validator(mode="after")
    def _something_to_change(self) -> TenantUpdateIn:
        if self.name is None and self.kind is None:
            raise ValueError("至少修改一项：名称或学校 / 个人模式")
        return self


class TenantSoftDeleteIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    confirm_name: str


class TenantInvitationOut(CamelModel):
    id: UUID
    email: str
    role: str
    status: str
    expires_at: datetime


class TenantCreatedOut(CamelModel):
    tenant: TenantAdminOut
    invitation: TenantInvitationOut
    #: 新建 Casdoor 账号时的一次性初始密码，只此一次；邮箱已有账号时为 ``None``。
    initial_password: str | None
