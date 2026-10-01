"""重置密码（阶段 14 R1，决策 53）：三个端点，各自的对象范围不同。

- ``POST /platform/users/{id}/reset-password``：运营池，任一账号（两个池都行），不能重置自己。
- ``POST /school/members/{userId}/reset-password``：学校管理员，只限本校**教师**（校管、他校成员一律 404）。
- ``POST /school/students/{studentId}/reset-password``：学校管理员 / 任教教师，本校已关联账号的学生。

共同约定：请求体可选 ``{newPassword}``——给了就是管理员自定义密码（响应里**不回显**，
``initialPassword`` 为空）；不给则系统生成一次性初始密码并在响应里返回一次。响应都带
``Cache-Control: no-store``；审计 ``user.reset_password``（detail 不含密码）；
未配置 Casdoor 管理凭据 → 503、上游失败 → 502，两者都发生在写审计之前，
本地什么都不留；密码不进日志。

另有 ``POST /account/change-password``：登录用户修改**自己**的密码，必须提供当前密码，新密码规则同上。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.auth.verify import is_ops_organization
from jianti_adapters.db.enums import MembershipRole, UserPool
from jianti_adapters.identity.password_reset import reset_password, resolve_casdoor_username
from jianti_adapters.platform.users_repository import SqlUsersRepository
from jianti_adapters.school.members_repository import SqlSchoolMembersRepository
from jianti_adapters.teaching.classes_repository import ClassesRepository
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.audit import audit
from jianti_api.deps import current_claims, get_casdoor_admin, get_session, require, require_ops
from jianti_api.password_schemas import ChangePasswordIn, ChangePasswordOut, PasswordResetIn, PasswordResetOut
from jianti_core.config import settings
from jianti_core.errors import (
    CannotResetSelfError,
    NotFoundError,
    PasswordUnchangedError,
    StudentHasNoAccountError,
    UserNotResettableError,
)
from jianti_core.types import PLATFORM_TENANT_ID, TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.policy import Action
from jianti_domains.identity.ports import CasdoorAdminPort
from jianti_domains.teaching.access import can_manage_student

platform_router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])
school_router = APIRouter(prefix="/school", tags=["school"])
account_router = APIRouter(prefix="/account", tags=["account"])

Session = Annotated[AsyncSession, Depends(get_session)]
Casdoor = Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)]


def _org(pool: UserPool) -> str:
    return settings.casdoor_org_ops if pool == UserPool.OPS else settings.casdoor_org_biz


def _custom(payload: PasswordResetIn | None) -> str | None:
    """管理员指定的新密码；没带请求体或没带 ``newPassword`` → ``None``（由系统生成）。"""
    return None if payload is None else payload.new_password


def _reset_out(user_id: UUID, password: str, payload: PasswordResetIn | None) -> PasswordResetOut:
    """管理员自己定的密码不回显；只有系统生成的初始密码才随响应返回一次。"""
    return PasswordResetOut(user_id=user_id, initial_password=password if _custom(payload) is None else None)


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
    payload: PasswordResetIn | None = None,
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
    password = await reset_password(
        casdoor,
        organization=_org(pool),
        casdoor_id=casdoor_id,
        email=email,
        new_password=_custom(payload),
    )
    await audit(
        session,
        claims,
        tenant_id=tenant_id,
        action=AuditAction.USER_RESET_PASSWORD,
        target_type="user",
        target_id=uid,
        detail={"pool": pool.value, "custom": _custom(payload) is not None},
    )
    return _reset_out(uid, password, payload)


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
    payload: PasswordResetIn | None = None,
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
        casdoor,
        organization=_org(user.pool),
        casdoor_id=user.casdoor_id,
        email=user.email,
        new_password=_custom(payload),
    )
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.USER_RESET_PASSWORD,
        target_type="user",
        target_id=user_id,
        detail={"role": member.role.value, "custom": _custom(payload) is not None},
    )
    return _reset_out(user_id, password, payload)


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
    payload: PasswordResetIn | None = None,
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
        casdoor,
        organization=_org(user.pool),
        casdoor_id=user.casdoor_id,
        email=user.email,
        new_password=_custom(payload),
    )
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.USER_RESET_PASSWORD,
        target_type="user",
        target_id=user.id,
        detail={"role": "student", "studentId": str(student.id), "custom": _custom(payload) is not None},
    )
    return _reset_out(user.id, password, payload)


@account_router.post(
    "/change-password",
    response_model=ChangePasswordOut,
    status_code=200,
    operation_id="changeOwnPassword",
    summary="登录用户修改自己的密码（需提供当前密码）",
)
async def change_own_password(
    payload: ChangePasswordIn,
    response: Response,
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Session,
    casdoor: Casdoor,
) -> ChangePasswordOut:
    """任何已登录用户（教师 / 学生 / 校管 / 运营）都能改自己的密码，不依赖租户成员关系。

    账号只取 token 里的 ``sub`` / ``organization``：不接受请求体里的用户标识，改不了别人的。
    组织必须是业务池或运营池之一（防止别的 Casdoor 应用签发的 token 借道）。
    """
    response.headers["Cache-Control"] = "no-store"
    if claims.organization not in (settings.casdoor_org_biz, settings.casdoor_org_ops):
        raise NotFoundError()
    if payload.current_password == payload.new_password:
        raise PasswordUnchangedError()
    username = await resolve_casdoor_username(
        casdoor, organization=claims.organization, casdoor_id=claims.sub, email=claims.email
    )
    if username is None:
        raise UserNotResettableError("找不到你在账号服务中的账号，无法修改密码")
    await casdoor.change_password(
        organization=claims.organization,
        username=username,
        current_password=payload.current_password,
        new_password=payload.new_password,
    )
    user = await get_user_by_casdoor_id(session, claims.sub)
    if user is not None:
        tenant_id = (
            await SqlUsersRepository(session).first_membership_tenant_id(user.id) or PLATFORM_TENANT_ID
        )
        await SqlAuditRepository().record(
            session,
            tenant_id=tenant_id,
            actor_user_id=user.id,
            actor_pool="ops" if is_ops_organization(claims) else "biz",
            action=AuditAction.USER_CHANGE_PASSWORD,
            target_type="user",
            target_id=str(user.id),
            detail=None,
        )
    return ChangePasswordOut()
