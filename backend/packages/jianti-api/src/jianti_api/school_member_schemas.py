"""学校成员、邀请与班级任教的请求/响应模型（阶段 14 C1）。"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field

from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel

MemberRoleFilter = Literal["teacher", "school_admin"]
MemberStatus = Literal["active", "invited", "disabled"]
InvitationStatusValue = Literal["pending", "accepted", "revoked", "expired"]


class MemberClassOut(CamelModel):
    class_id: UUID
    name: str
    role: Literal["lead", "assistant"]
    is_head: bool


class SchoolMemberOut(CamelModel):
    user_id: UUID
    display_name: str
    email: str | None
    role: MemberRoleFilter
    status: MemberStatus
    classes: list[MemberClassOut]


class ListSchoolMembersParams(PageParams):
    role: MemberRoleFilter | None = None
    status: MemberStatus | None = None
    q: str | None = Field(None, max_length=100)


class SchoolMemberStatusOut(CamelModel):
    user_id: UUID
    status: MemberStatus


class InvitationCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=3, max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    role: MemberRoleFilter = "teacher"


class SchoolInvitationOut(CamelModel):
    id: UUID
    email: str
    role: MemberRoleFilter
    status: InvitationStatusValue
    expires_at: datetime
    created_at: datetime


class InvitationCreatedOut(CamelModel):
    invitation: SchoolInvitationOut
    #: 新建账号时的一次性初始密码，只此一次；邮箱已有账号时为 ``None``。
    initial_password: str | None
    #: 教师端登录地址（``APP_BASE_URL``）。
    login_url: str


class ListSchoolInvitationsParams(PageParams):
    #: 缺省只看待接受；``all`` 返回全部状态。
    status: InvitationStatusValue | Literal["all"] = "pending"


class ClassTeacherIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    user_id: UUID
    role: Literal["lead", "assistant"]


class ClassTeachersIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    head_teacher_id: UUID | None = None
    teachers: list[ClassTeacherIn]


class ClassTeacherOut(CamelModel):
    user_id: UUID
    display_name: str
    role: Literal["lead", "assistant"]


class ClassTeachersOut(CamelModel):
    class_id: UUID
    head_teacher_id: UUID | None
    teachers: list[ClassTeacherOut]
