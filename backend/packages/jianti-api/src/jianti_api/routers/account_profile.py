"""账号资料修改（邮箱 / 显示名）：

- ``PATCH /platform/users/{id}``：运营改任一用户（两个池都行）的显示名与邮箱；
- ``PUT /school/students/{studentId}/email``：校管 / 任教教师给本校已开通账号的学生绑定 / 解绑邮箱
  （与 ``/school/students/{id}/reset-password`` 同一道门与同一对象范围）。

账号服务是事实来源（用户每次登录都会用 token 里的资料覆盖本地镜像），所以先改 Casdoor 再改本地；
邮箱已被他人使用 → 409 ``email_taken``；未配置管理凭据 → 503、上游失败 → 502，都发生在写审计之前。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.db.enums import UserPool
from jianti_adapters.identity.profile_update import update_user_profile
from jianti_adapters.platform.users_repository import SqlUsersRepository
from jianti_adapters.teaching.classes_repository import ClassesRepository
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.account_profile_schemas import (
    PlatformUserUpdateIn,
    PlatformUserUpdateOut,
    StudentEmailIn,
    StudentEmailOut,
)
from jianti_api.audit import audit
from jianti_api.deps import get_casdoor_admin, get_session, require, require_ops
from jianti_core.config import settings
from jianti_core.errors import NotFoundError, StudentHasNoAccountError
from jianti_core.types import PLATFORM_TENANT_ID, TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.accounts import is_placeholder_email
from jianti_domains.identity.policy import Action
from jianti_domains.identity.ports import CasdoorAdminPort
from jianti_domains.teaching.access import can_manage_student

platform_router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])
school_router = APIRouter(prefix="/school", tags=["school"])

Session = Annotated[AsyncSession, Depends(get_session)]
Casdoor = Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)]


def _org(pool: UserPool) -> str:
    return settings.casdoor_org_ops if pool == UserPool.OPS else settings.casdoor_org_biz


@platform_router.patch(
    "/users/{user_id}",
    response_model=PlatformUserUpdateOut,
    status_code=200,
    operation_id="updatePlatformUser",
    summary="运营修改用户资料（显示名、邮箱）",
)
async def update_platform_user(
    user_id: UUID,
    payload: PlatformUserUpdateIn,
    claims: Annotated[TokenClaims, Depends(require_ops)],
    session: Session,
    casdoor: Casdoor,
) -> PlatformUserUpdateOut:
    repo = SqlUsersRepository(session)
    user = await repo.get(user_id)
    if user is None:
        raise NotFoundError()
    tenant_id = await repo.first_membership_tenant_id(user.id) or PLATFORM_TENANT_ID
    changed = [
        name
        for name, value, current in (
            ("displayName", payload.display_name, user.display_name),
            ("email", payload.email, user.email),
        )
        if value is not None and value != current
    ]
    if changed:
        await update_user_profile(
            session,
            casdoor,
            user=user,
            organization=_org(user.pool),
            email=payload.email,
            display_name=payload.display_name,
        )
        await audit(
            session,
            claims,
            tenant_id=tenant_id,
            action=AuditAction.USER_UPDATE_PROFILE,
            target_type="user",
            target_id=user.id,
            detail={"pool": user.pool.value, "fields": changed},
        )
    return PlatformUserUpdateOut(id=user.id, email=user.email, display_name=user.display_name)


@school_router.put(
    "/students/{student_id}/email",
    response_model=StudentEmailOut,
    status_code=200,
    operation_id="setStudentEmail",
    summary="绑定 / 解绑学生账号的邮箱",
)
async def set_student_email(
    student_id: UUID,
    payload: StudentEmailIn,
    ctx: Annotated[TenantContext, Depends(require(Action.STUDENT_ROSTER_IMPORT))],
    session: Session,
    casdoor: Casdoor,
) -> StudentEmailOut:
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

    await update_user_profile(
        session,
        casdoor,
        user=user,
        organization=_org(user.pool),
        email=payload.email,
        reset_to_placeholder_email=payload.email is None,
    )
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.USER_UPDATE_PROFILE,
        target_type="user",
        target_id=user.id,
        detail={
            "role": "student",
            "studentId": str(student.id),
            "fields": ["email"],
            "bound": payload.email is not None,
        },
    )
    return StudentEmailOut(user_id=user.id, email=None if is_placeholder_email(user.email) else user.email)
