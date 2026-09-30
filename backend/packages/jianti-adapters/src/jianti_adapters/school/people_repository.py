"""人员与班级关系图（阶段 14 R2）：运营看任一租户、校管看本校，共用同一份读取。

固定 7 条 SQL，与租户规模无关：角色计数、无账号花名册计数、三个角色各一次成员查询（上限
``ROLE_CAP`` + 1 探测截断）、班级（学生数与已关联账号数用相关子查询）、任教关系。只读。
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ClassTeacherRole, MembershipRole, MembershipStatus, TenantKind
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_adapters.db.models.teaching import ClassStudent, ClassTeacher, Student, TeachingClass
from jianti_core.errors import NotFoundError

ROLE_CAP = 500
_ROLE_ORDER = (MembershipRole.SCHOOL_ADMIN, MembershipRole.TEACHER, MembershipRole.STUDENT)


@dataclass(frozen=True, slots=True)
class PeopleMember:
    user_id: UUID
    display_name: str
    email: str | None
    role: MembershipRole
    status: MembershipStatus


@dataclass(frozen=True, slots=True)
class PeopleClass:
    id: UUID
    name: str
    grade: str
    school_year: str
    subject: str | None
    archived: bool
    head_teacher_id: UUID | None
    student_count: int
    linked_student_count: int


@dataclass(frozen=True, slots=True)
class PeopleTeacherClass:
    user_id: UUID
    class_id: UUID
    role: ClassTeacherRole
    is_head: bool


@dataclass(frozen=True, slots=True)
class PeopleGraph:
    members: list[PeopleMember]
    classes: list[PeopleClass]
    teacher_classes: list[PeopleTeacherClass]
    admins: int
    teachers: int
    students_with_account: int
    students_roster_only: int
    truncated: bool


async def ensure_managed_school(session: AsyncSession, tenant_id: UUID) -> None:
    """运营入口用：租户不存在或是平台租户 → 404。"""
    found = (
        await session.execute(
            select(Tenant.id).where(Tenant.id == tenant_id, Tenant.kind != TenantKind.PLATFORM)
        )
    ).scalar_one_or_none()
    if found is None:
        raise NotFoundError()


async def load_people(session: AsyncSession, tenant_id: UUID, *, include_archived: bool) -> PeopleGraph:
    role_counts = {
        role: int(n)
        for role, n in (
            await session.execute(
                select(TenantMember.role, func.count())
                .where(TenantMember.tenant_id == tenant_id)
                .group_by(TenantMember.role)
            )
        ).all()
    }
    roster_only = (
        await session.execute(
            select(func.count())
            .select_from(Student)
            .where(Student.tenant_id == tenant_id, Student.user_id.is_(None))
        )
    ).scalar_one()

    members: list[PeopleMember] = []
    truncated = False
    for role in _ROLE_ORDER:
        rows = (
            await session.execute(
                select(TenantMember, User)
                .join(User, User.id == TenantMember.user_id)
                .where(TenantMember.tenant_id == tenant_id, TenantMember.role == role)
                .order_by(User.display_name, User.id)
                .limit(ROLE_CAP + 1)
            )
        ).all()
        if len(rows) > ROLE_CAP:
            truncated = True
            rows = rows[:ROLE_CAP]
        members.extend(
            PeopleMember(
                user_id=user.id,
                display_name=user.display_name,
                email=user.email,
                role=member.role,
                status=member.status,
            )
            for member, user in rows
        )

    student_count = (
        select(func.count())
        .select_from(ClassStudent)
        .where(ClassStudent.class_id == TeachingClass.id)
        .correlate(TeachingClass)
        .scalar_subquery()
    )
    linked_count = (
        select(func.count())
        .select_from(ClassStudent)
        .join(Student, Student.id == ClassStudent.student_id)
        .where(ClassStudent.class_id == TeachingClass.id, Student.user_id.is_not(None))
        .correlate(TeachingClass)
        .scalar_subquery()
    )
    class_stmt = select(TeachingClass, student_count, linked_count).where(
        TeachingClass.tenant_id == tenant_id
    )
    if not include_archived:
        class_stmt = class_stmt.where(TeachingClass.archived.is_(False))
    class_rows = (
        await session.execute(class_stmt.order_by(TeachingClass.school_year.desc(), TeachingClass.name))
    ).all()
    classes = [
        PeopleClass(
            id=c.id,
            name=c.name,
            grade=c.grade,
            school_year=c.school_year,
            subject=c.subject,
            archived=c.archived,
            head_teacher_id=c.head_teacher_id,
            student_count=int(total),
            linked_student_count=int(linked),
        )
        for c, total, linked in class_rows
    ]
    heads = {c.id: c.head_teacher_id for c in classes}

    link_stmt = (
        select(ClassTeacher)
        .join(TeachingClass, TeachingClass.id == ClassTeacher.class_id)
        .where(ClassTeacher.tenant_id == tenant_id)
    )
    if not include_archived:
        link_stmt = link_stmt.where(TeachingClass.archived.is_(False))
    links = (await session.execute(link_stmt.order_by(ClassTeacher.class_id, ClassTeacher.user_id))).scalars()
    teacher_classes = [
        PeopleTeacherClass(
            user_id=link.user_id,
            class_id=link.class_id,
            role=link.role,
            is_head=heads.get(link.class_id) == link.user_id,
        )
        for link in links
    ]

    return PeopleGraph(
        members=members,
        classes=classes,
        teacher_classes=teacher_classes,
        admins=role_counts.get(MembershipRole.SCHOOL_ADMIN, 0),
        teachers=role_counts.get(MembershipRole.TEACHER, 0),
        students_with_account=role_counts.get(MembershipRole.STUDENT, 0),
        students_roster_only=int(roster_only),
        truncated=truncated,
    )
