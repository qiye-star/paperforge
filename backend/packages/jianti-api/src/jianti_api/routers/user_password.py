"""重置密码（阶段 14 R1，决策 53）：三个端点，各自的对象范围不同。

- ``POST /platform/users/{id}/reset-password``：运营池，任一账号（两个池都行），不能重置自己。
- ``POST /school/members/{userId}/reset-password``：学校管理员，只限本校**教师**（校管、他校成员一律 404）。
- ``POST /school/students/{studentId}/reset-password``：学校管理员 / 任教教师，本校已关联账号的学生。

共同约定：响应 ``{userId, initialPassword}`` + ``Cache-Control: no-store``；审计 ``user.reset_password``
（detail 不含密码）；未配置 Casdoor 管理凭据 → 503、上游失败 → 502，两者都发生在写审计之前，
本地什么都不留；密码不进日志。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.db.enums import MembershipRole, UserPool
from jianti_adapters.identity.password_reset import reset_password
from jianti_adapters.platform.users_repository import SqlUsersRepository
from jianti_adapters.school.members_repository import SqlSchoolMembersRepository
from jianti_adapters.teaching.classes_repository import ClassesRepository
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.audit import audit
from jianti_api.deps import get_casdoor_admin, get_session, require, require_ops
from jianti_api.password_schemas import PasswordResetOut
from jianti_core.config import settings
from jianti_core.errors import CannotResetSelfError, NotFoundError, StudentHasNoAccountError
from jianti_core.types import PLATFORM_TENANT_ID, TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.policy import Action
from jianti_domains.identity.ports import CasdoorAdminPort
from jianti_domains.teaching.access import can_manage_student

platform_router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])
school_router = APIRouter(prefix="/school", tags=["school"])

Session = Annotated[AsyncSession, Depends(get_session)]
Casdoor = Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)]


def _org(pool: UserPool) -> str:
    return settings.casdoor_org_ops if pool == UserPool.OPS else settings.casdoor_org_biz


@platform_router.post(
    "/users/{user_id}/reset-password",
    response_model=PasswordResetOut,
    status_code=200,
    operation_id="resetPlatformUserPassword",
    summary="运营重置任一账号的密码",
)
async def reset_platform_user_password(
    user_id: UUID,
    response: Response,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Session,
    casdoor: Casdoor,
) -> PasswordResetOut:
    response.headers["Cache-Control"] = "no-store"
    repo = SqlUsersRepository(session)
    user = await repo.get(user_id)
    if user is None:
        raise NotFoundError()
    if user.casdoor_id == claims.sub:
        raise CannotResetSelfError()
    uid, casdoor_id, email, pool = user.id, user.casdoor_id, user.email, user.pool
    tenant_id = await repo.first_membership_tenant_id(uid) or PLATFORM_TENANT_ID
    password = await reset_password(casdoor, organization=_org(pool), casdoor_id=casdoor_id, email=email)
    await audit(
        session,
        claims,
        tenant_id=tenant_id,
        action=AuditAction.USER_RESET_PASSWORD,
        target_type="user",
        target_id=uid,
        detail={"pool": pool.value},
    )
    return PasswordResetOut(user_id=uid, initial_password=password)


@school_router.post(
    "/members/{user_id}/reset-password",
    response_model=PasswordResetOut,
    status_code=200,
    operation_id="resetSchoolMemberPassword",
    summary="学校管理员重置本校教师的密码",
)
async def reset_school_member_password(
    user_id: UUID,
    response: Response,
    ctx: Annotated[TenantContext, Depends(require(Action.TEACHER_ACCOUNT_MANAGE))],
    session: Session,
    casdoor: Casdoor,
) -> PasswordResetOut:
    response.headers["Cache-Control"] = "no-store"
    member = await SqlSchoolMembersRepository(session).get_member(ctx.tenant_id, user_id)
    if member is None:
        raise NotFoundError()
    if user_id == ctx.user_id:
        raise CannotResetSelfError()
    # 校管账号不可由学校管理员重置：与「不存在」同一响应。
    if member.role is not MembershipRole.TEACHER:
        raise NotFoundError()
    user = await SqlUsersRepository(session).get(user_id)
    if user is None:
        raise NotFoundError()
    password = await reset_password(
        casdoor, organization=_org(user.pool), casdoor_id=user.casdoor_id, email=user.email
    )
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.USER_RESET_PASSWORD,
        target_type="user",
        target_id=user_id,
        detail={"role": member.role.value},
    )
    return PasswordResetOut(user_id=user_id, initial_password=password)


@school_router.post(
    "/students/{student_id}/reset-password",
    response_model=PasswordResetOut,
    status_code=200,
    operation_id="resetStudentPassword",
    summary="重置学生账号的密码",
)
async def reset_student_password(
    student_id: UUID,
    response: Response,
    ctx: Annotated[TenantContext, Depends(require(Action.STUDENT_ROSTER_IMPORT))],
    session: Session,
    casdoor: Casdoor,
) -> PasswordResetOut:
    response.headers["Cache-Control"] = "no-store"
    repo = ClassesRepository(session, ctx.tenant_id)
    student = await repo.get_student(student_id)
    if student is None:
        raise NotFoundError()
    taught = await taught_class_ids(session, ctx)
    if not can_manage_student(
        ctx, taught_class_ids=taught, student_class_ids=await repo.student_class_ids(student.id)
    ):
        raise NotFoundError()
    if student.user_id is None:
        raise StudentHasNoAccountError()
    user = await SqlUsersRepository(session).get(student.user_id)
    if user is None:
        raise StudentHasNoAccountError()
    password = await reset_password(
        casdoor, organization=_org(user.pool), casdoor_id=user.casdoor_id, email=user.email
    )
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.USER_RESET_PASSWORD,
        target_type="user",
        target_id=user.id,
        detail={"role": "student", "studentId": str(student.id)},
    )
    return PasswordResetOut(user_id=user.id, initial_password=password)
