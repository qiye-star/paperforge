"""学校成员与任教管理 ``/school/members|invitations|classes/{id}/teachers``（阶段 14 C1）。

全部 ``require(Action.TEACHER_ACCOUNT_MANAGE)``（教师/学生 → 404），一律限定在 ``ctx.tenant_id``；
写操作记审计（``member.invite`` / ``member.revoke_invite`` / ``member.disable`` / ``member.enable``）。
停用只翻转 ``tenant_members.status``，数据归属列不动；被停用者的下一个请求由 A2（deps）拦成
``tenant_disabled``/``forbidden``。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ClassTeacherRole, InvitationStatus, MembershipRole, MembershipStatus
from jianti_adapters.db.models.identity import Invitation
from jianti_adapters.identity.invitations import InvitationService
from jianti_adapters.school.members_repository import SqlSchoolMembersRepository
from jianti_api.audit import audit
from jianti_api.deps import get_casdoor_admin, get_session, require
from jianti_api.pagination import Page, Pagination
from jianti_api.school_member_schemas import (
    ClassTeacherOut,
    ClassTeachersIn,
    ClassTeachersOut,
    InvitationCreatedOut,
    InvitationCreateIn,
    ListSchoolInvitationsParams,
    ListSchoolMembersParams,
    MemberClassOut,
    SchoolInvitationOut,
    SchoolMemberOut,
    SchoolMemberStatusOut,
)
from jianti_core.config import settings
from jianti_core.errors import (
    CannotDisableSelfError,
    ClassTeachersInvalidError,
    LastSchoolAdminError,
    NotFoundError,
)
from jianti_core.types import Role, TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.policy import Action
from jianti_domains.identity.ports import CasdoorAdminPort

router = APIRouter(prefix="/school", tags=["school"])
_invitations = InvitationService()

Manager = Annotated[TenantContext, Depends(require(Action.TEACHER_ACCOUNT_MANAGE))]
Session = Annotated[AsyncSession, Depends(get_session)]


def _invitation_out(invitation: Invitation) -> SchoolInvitationOut:
    return SchoolInvitationOut.model_validate(
        {
            "id": invitation.id,
            "email": invitation.email,
            "role": invitation.role.value,
            "status": invitation.status.value,
            "expires_at": invitation.expires_at,
            "created_at": invitation.created_at,
        }
    )


@router.get(
    "/members",
    response_model=Page[SchoolMemberOut],
    status_code=200,
    operation_id="listSchoolMembers",
    summary="本校教师与管理员列表",
)
async def list_school_members(
    ctx: Manager, session: Session, params: Annotated[ListSchoolMembersParams, Query()]
) -> Page[SchoolMemberOut]:
    rows, total = await SqlSchoolMembersRepository(session).list_page(
        ctx.tenant_id,
        role=MembershipRole(params.role) if params.role else None,
        status=MembershipStatus(params.status) if params.status else None,
        q=params.q,
        page=params.page,
        page_size=params.page_size,
    )
    items = [
        SchoolMemberOut.model_validate(
            {
                "user_id": row.user.id,
                "display_name": row.user.display_name,
                "email": row.user.email,
                "role": row.member.role.value,
                "status": row.member.status.value,
                "classes": [
                    MemberClassOut.model_validate(
                        {"class_id": c.class_id, "name": c.name, "role": c.role.value, "is_head": c.is_head}
                    )
                    for c in row.classes
                ],
            }
        )
        for row in rows
    ]
    return Page[SchoolMemberOut](items=items, pagination=Pagination.build(params, total))


@router.post(
    "/invitations",
    response_model=InvitationCreatedOut,
    status_code=201,
    operation_id="createSchoolInvitation",
    summary="邀请教师或管理员加入本校",
)
async def create_school_invitation(
    payload: InvitationCreateIn,
    ctx: Manager,
    session: Session,
    casdoor: Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)],
    response: Response,
) -> InvitationCreatedOut:
    # 回执里可能带一次性初始密码（终审 I5，与名册导入同口径）：不许任何一层缓存。
    response.headers["Cache-Control"] = "no-store"
    role = MembershipRole(payload.role)
    if role is MembershipRole.SCHOOL_ADMIN and ctx.role != Role.SCHOOL_ADMIN:
        raise NotFoundError()
    created = await _invitations.create(
        session,
        casdoor,
        tenant_id=ctx.tenant_id,
        email=payload.email,
        role=role,
        invited_by=ctx.user_id,
        organization=settings.casdoor_org_biz,
    )
    invitation = created.invitation
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.MEMBER_INVITE,
        target_type="invitation",
        target_id=invitation.id,
        detail={"email": invitation.email, "role": role.value},
    )
    return InvitationCreatedOut(
        invitation=_invitation_out(invitation),
        initial_password=created.initial_password,
        login_url=settings.app_base_url.rstrip("/") + "/",
    )


@router.get(
    "/invitations",
    response_model=Page[SchoolInvitationOut],
    status_code=200,
    operation_id="listSchoolInvitations",
    summary="本校邀请列表",
)
async def list_school_invitations(
    ctx: Manager, session: Session, params: Annotated[ListSchoolInvitationsParams, Query()]
) -> Page[SchoolInvitationOut]:
    status = None if params.status == "all" else InvitationStatus(params.status)
    rows = await _invitations.list_for_tenant(session, tenant_id=ctx.tenant_id, status=status)
    start = (params.page - 1) * params.page_size
    window = rows[start : start + params.page_size]
    return Page[SchoolInvitationOut](
        items=[_invitation_out(row) for row in window], pagination=Pagination.build(params, len(rows))
    )


@router.delete(
    "/invitations/{invitation_id}",
    status_code=204,
    response_class=Response,
    operation_id="revokeSchoolInvitation",
    summary="撤销邀请",
)
async def revoke_school_invitation(invitation_id: UUID, ctx: Manager, session: Session) -> Response:
    invitation = await _invitations.revoke(session, tenant_id=ctx.tenant_id, invitation_id=invitation_id)
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.MEMBER_REVOKE_INVITE,
        target_type="invitation",
        target_id=invitation.id,
        detail={"email": invitation.email},
    )
    return Response(status_code=204)


async def _change_member_status(
    user_id: UUID, *, target: MembershipStatus, ctx: TenantContext, session: AsyncSession
) -> SchoolMemberStatusOut:
    repo = SqlSchoolMembersRepository(session)
    member = await repo.get_member(ctx.tenant_id, user_id)
    if member is None:
        raise NotFoundError()
    disabling = target is MembershipStatus.DISABLED
    if disabling:
        if user_id == ctx.user_id:
            raise CannotDisableSelfError()
        if (
            member.role is MembershipRole.SCHOOL_ADMIN
            and member.status is MembershipStatus.ACTIVE
            and await repo.count_active_admins(ctx.tenant_id, excluding=user_id) == 0
        ):
            raise LastSchoolAdminError()
    if member.status is not target:
        await repo.set_status(member, target)
        await audit(
            session,
            ctx,
            tenant_id=ctx.tenant_id,
            action=AuditAction.MEMBER_DISABLE if disabling else AuditAction.MEMBER_ENABLE,
            target_type="user",
            target_id=user_id,
            detail={"role": member.role.value},
        )
    return SchoolMemberStatusOut.model_validate({"user_id": user_id, "status": target.value})


@router.post(
    "/members/{user_id}/disable",
    response_model=SchoolMemberStatusOut,
    status_code=200,
    operation_id="disableSchoolMember",
    summary="停用本校成员",
)
async def disable_school_member(user_id: UUID, ctx: Manager, session: Session) -> SchoolMemberStatusOut:
    return await _change_member_status(user_id, target=MembershipStatus.DISABLED, ctx=ctx, session=session)


@router.post(
    "/members/{user_id}/enable",
    response_model=SchoolMemberStatusOut,
    status_code=200,
    operation_id="enableSchoolMember",
    summary="启用本校成员",
)
async def enable_school_member(user_id: UUID, ctx: Manager, session: Session) -> SchoolMemberStatusOut:
    return await _change_member_status(user_id, target=MembershipStatus.ACTIVE, ctx=ctx, session=session)


@router.put(
    "/classes/{class_id}/teachers",
    response_model=ClassTeachersOut,
    status_code=200,
    operation_id="replaceClassTeachers",
    summary="设置班级班主任与任教教师",
)
async def replace_class_teachers(
    class_id: UUID, payload: ClassTeachersIn, ctx: Manager, session: Session
) -> ClassTeachersOut:
    repo = SqlSchoolMembersRepository(session)
    klass = await repo.get_class(ctx.tenant_id, class_id)
    if klass is None:
        raise NotFoundError()

    ids = [t.user_id for t in payload.teachers]
    if len(set(ids)) != len(ids):
        raise ClassTeachersInvalidError("同一位教师不能重复出现")
    if not any(t.role == "lead" for t in payload.teachers):
        raise ClassTeachersInvalidError("至少要有一位任课教师（lead）")
    wanted = set(ids)
    if payload.head_teacher_id is not None:
        wanted.add(payload.head_teacher_id)
    names = await repo.active_teacher_names(ctx.tenant_id, list(wanted))
    missing = sorted(str(uid) for uid in wanted - names.keys())
    if missing:
        raise ClassTeachersInvalidError("成员不是本校可用的教师", user_ids=missing)

    await repo.replace_class_teachers(
        klass,
        head_teacher_id=payload.head_teacher_id,
        teachers=[(t.user_id, ClassTeacherRole(t.role)) for t in payload.teachers],
    )
    return ClassTeachersOut(
        class_id=klass.id,
        head_teacher_id=payload.head_teacher_id,
        teachers=[
            ClassTeacherOut(user_id=t.user_id, display_name=names[t.user_id], role=t.role)
            for t in payload.teachers
        ],
    )
