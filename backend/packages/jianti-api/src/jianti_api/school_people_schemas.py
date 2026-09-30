"""人员与班级关系图的响应模型（阶段 14 R2）：运营端与学校端共用同一份 ``TenantPeopleOut``。"""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import Field

from jianti_api.schemas import CamelModel

PeopleRole = Literal["school_admin", "teacher", "student"]
PeopleMemberStatus = Literal["active", "invited", "disabled"]


class PeopleMemberOut(CamelModel):
    user_id: UUID
    display_name: str
    email: str | None
    role: PeopleRole
    status: PeopleMemberStatus


class PeopleClassOut(CamelModel):
    id: UUID
    name: str
    grade: str
    school_year: str
    subject: str | None = None
    archived: bool
    head_teacher_id: UUID | None
    student_count: int
    linked_student_count: int


class PeopleTeacherClassOut(CamelModel):
    user_id: UUID
    class_id: UUID
    role: Literal["lead", "assistant"]
    is_head: bool


class PeopleCountsOut(CamelModel):
    admins: int
    teachers: int
    students_with_account: int
    students_roster_only: int
    classes: int


class TenantPeopleOut(CamelModel):
    members: list[PeopleMemberOut]
    classes: list[PeopleClassOut]
    teacher_classes: list[PeopleTeacherClassOut]
    counts: PeopleCountsOut
    #: 任一角色的成员数超过单角色上限（500）而被截断。
    truncated: bool


class PeopleParams(CamelModel):
    include_archived: bool = Field(False)
