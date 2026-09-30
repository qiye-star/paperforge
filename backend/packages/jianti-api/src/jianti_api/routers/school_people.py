"""``GET /school/people``：本校人员与班级关系图（阶段 14 R2，决策 53）。

``require(Action.TEACHER_ACCOUNT_MANAGE)``（教师/学生 → 404），只读本人所在租户。与运营端
``GET /platform/tenants/{id}/people`` 返回同一 schema。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.school.people_repository import PeopleGraph, load_people
from jianti_api.deps import get_session, require
from jianti_api.school_people_schemas import (
    PeopleClassOut,
    PeopleCountsOut,
    PeopleMemberOut,
    PeopleParams,
    PeopleTeacherClassOut,
    TenantPeopleOut,
)
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/school", tags=["school"])

Manager = Annotated[TenantContext, Depends(require(Action.TEACHER_ACCOUNT_MANAGE))]


def people_out(graph: PeopleGraph) -> TenantPeopleOut:
    return TenantPeopleOut.model_validate(
        {
            "members": [
                {
                    "user_id": m.user_id,
                    "display_name": m.display_name,
                    "email": m.email,
                    "role": m.role.value,
                    "status": m.status.value,
                }
                for m in graph.members
            ],
            "classes": [
                {
                    "id": c.id,
                    "name": c.name,
                    "grade": c.grade,
                    "school_year": c.school_year,
                    "subject": c.subject,
                    "archived": c.archived,
                    "head_teacher_id": c.head_teacher_id,
                    "student_count": c.student_count,
                    "linked_student_count": c.linked_student_count,
                }
                for c in graph.classes
            ],
            "teacher_classes": [
                {
                    "user_id": t.user_id,
                    "class_id": t.class_id,
                    "role": t.role.value,
                    "is_head": t.is_head,
                }
                for t in graph.teacher_classes
            ],
            "counts": {
                "admins": graph.admins,
                "teachers": graph.teachers,
                "students_with_account": graph.students_with_account,
                "students_roster_only": graph.students_roster_only,
                "classes": len(graph.classes),
            },
            "truncated": graph.truncated,
        }
    )


@router.get(
    "/people",
    response_model=TenantPeopleOut,
    status_code=200,
    operation_id="getSchoolPeople",
    summary="本校人员与班级关系",
)
async def get_school_people(
    ctx: Manager,
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[PeopleParams, Query()],
) -> TenantPeopleOut:
    return people_out(await load_people(session, ctx.tenant_id, include_archived=params.include_archived))
