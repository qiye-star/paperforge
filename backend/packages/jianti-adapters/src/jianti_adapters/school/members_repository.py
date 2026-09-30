"""学校成员目录与班级任教（阶段 14 C1）：全部按 ``tenant_id`` 限定。

只 flush，不提交——事务边界在请求的 ``get_session``。停用/启用只翻转 ``tenant_members.status``，
数据归属列（``created_by``/``owner`` 等）一律不动。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ClassTeacherRole, MembershipRole, MembershipStatus
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.teaching import ClassTeacher, TeachingClass

_STAFF_ROLES = (MembershipRole.TEACHER, MembershipRole.SCHOOL_ADMIN)


@dataclass(frozen=True, slots=True)
class MemberClassRow:
    class_id: UUID
    name: str
    role: ClassTeacherRole
    is_head: bool


@dataclass(frozen=True, slots=True)
class MemberRow:
    user: User
    member: TenantMember
    classes: tuple[MemberClassRow, ...]


class SqlSchoolMembersRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def list_page(
        self,
        tenant_id: UUID,
        *,
        role: MembershipRole | None,
        status: MembershipStatus | None,
        q: str | None,
        page: int,
        page_size: int,
    ) -> tuple[list[MemberRow], int]:
        roles = (role,) if role is not None else _STAFF_ROLES
        base = (
            select(TenantMember, User)
            .join(User, User.id == TenantMember.user_id)
            .where(TenantMember.tenant_id == tenant_id, TenantMember.role.in_(roles))
        )
        if status is not None:
            base = base.where(TenantMember.status == status)
        needle = (q or "").strip().lower()
        if needle:
            base = base.where(
                or_(
                    func.lower(func.coalesce(User.email, "")).contains(needle, autoescape=True),
                    func.lower(User.display_name).contains(needle, autoescape=True),
                )
            )
        total = (await self._session.execute(select(func.count()).select_from(base.subquery()))).scalar_one()
        rows = (
            await self._session.execute(
                base.order_by(User.display_name, User.id).limit(page_size).offset((page - 1) * page_size)
            )
        ).all()
        user_ids = [user.id for _, user in rows]
        classes = await self._classes_for(tenant_id, user_ids)
        return [
            MemberRow(user=user, member=member, classes=tuple(classes.get(user.id, ())))
            for member, user in rows
        ], total

    async def _classes_for(
        self, tenant_id: UUID, user_ids: Sequence[UUID]
    ) -> dict[UUID, list[MemberClassRow]]:
        if not user_ids:
            return {}
        rows = (
            await self._session.execute(
                select(
                    ClassTeacher.user_id,
                    TeachingClass.id,
                    TeachingClass.name,
                    ClassTeacher.role,
                    TeachingClass.head_teacher_id,
                )
                .join(TeachingClass, TeachingClass.id == ClassTeacher.class_id)
                .where(
                    ClassTeacher.tenant_id == tenant_id,
                    TeachingClass.tenant_id == tenant_id,
                    ClassTeacher.user_id.in_(user_ids),
                )
                .order_by(TeachingClass.name, TeachingClass.id)
            )
        ).all()
        result: dict[UUID, list[MemberClassRow]] = {}
        for user_id, class_id, name, role, head_id in rows:
            result.setdefault(user_id, []).append(
                MemberClassRow(class_id=class_id, name=name, role=role, is_head=head_id == user_id)
            )
        return result

    async def get_member(self, tenant_id: UUID, user_id: UUID) -> TenantMember | None:
        return (
            await self._session.execute(
                select(TenantMember).where(
                    TenantMember.tenant_id == tenant_id,
                    TenantMember.user_id == user_id,
                    TenantMember.role.in_(_STAFF_ROLES),
                )
            )
        ).scalar_one_or_none()

    async def count_active_admins(self, tenant_id: UUID, *, excluding: UUID | None = None) -> int:
        stmt = (
            select(func.count())
            .select_from(TenantMember)
            .join(User, User.id == TenantMember.user_id)
            .where(
                TenantMember.tenant_id == tenant_id,
                TenantMember.role == MembershipRole.SCHOOL_ADMIN,
                TenantMember.status == MembershipStatus.ACTIVE,
            )
        )
        if excluding is not None:
            stmt = stmt.where(TenantMember.user_id != excluding)
        return (await self._session.execute(stmt)).scalar_one()

    async def set_status(self, member: TenantMember, status: MembershipStatus) -> None:
        member.status = status
        await self._session.flush()

    async def get_class(self, tenant_id: UUID, class_id: UUID) -> TeachingClass | None:
        return (
            await self._session.execute(
                select(TeachingClass).where(
                    TeachingClass.id == class_id, TeachingClass.tenant_id == tenant_id
                )
            )
        ).scalar_one_or_none()

    async def active_teacher_names(self, tenant_id: UUID, user_ids: Sequence[UUID]) -> dict[UUID, str]:
        """``user_ids`` 中是本校**可用教师**成员的那些 → 显示名。"""
        if not user_ids:
            return {}
        rows = (
            await self._session.execute(
                select(User.id, User.display_name)
                .join(TenantMember, TenantMember.user_id == User.id)
                .where(
                    TenantMember.tenant_id == tenant_id,
                    TenantMember.role == MembershipRole.TEACHER,
                    TenantMember.status == MembershipStatus.ACTIVE,
                    User.id.in_(list(user_ids)),
                )
            )
        ).all()
        return {uid: name for uid, name in rows}

    async def replace_class_teachers(
        self,
        klass: TeachingClass,
        *,
        head_teacher_id: UUID | None,
        teachers: Sequence[tuple[UUID, ClassTeacherRole]],
    ) -> None:
        existing = (
            await self._session.execute(select(ClassTeacher).where(ClassTeacher.class_id == klass.id))
        ).scalars()
        for row in existing:
            await self._session.delete(row)
        await self._session.flush()
        for user_id, role in teachers:
            self._session.add(
                ClassTeacher(tenant_id=klass.tenant_id, class_id=klass.id, user_id=user_id, role=role)
            )
        klass.head_teacher_id = head_teacher_id
        await self._session.flush()
