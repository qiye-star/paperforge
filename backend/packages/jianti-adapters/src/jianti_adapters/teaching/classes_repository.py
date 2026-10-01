"""``/classes`` 八个端点的数据库读写（docs/plan/13 Task 3）。

规则很薄（同租户同学年内不重名、学号在租户内 upsert、账号一租户一学生的唯一约束）,没有单独的
``jianti_domains`` 模块——校验 + 落库风格照 ``jianti_adapters.papers.template_repository.
PaperTemplateRepository``：一个只持有 ``session``/``tenant_id`` 的小类，写前查一次 +
``IntegrityError`` 兜底真实并发竞态。

``student_count`` 按任务说明要求"一条聚合 SQL"（``LEFT JOIN class_students`` + ``COUNT``）；
``my_role`` 特意**不**塞进同一条聚合里——``ClassTeacher`` 与 ``TeachingClass`` 的 join 条件带着
``user_id`` 这个业务过滤，不是按主键对齐的 1:1 关联，把它的非聚合列（``role``）放进一条已经在
按 ``ClassStudent`` 做 ``COUNT`` 的分组查询里，会在部分方言（尤其是 PostgreSQL：它只认"分组列
覆盖了被引用表完整主键"这一种函数依赖）触发"非聚合列必须出现在 GROUP BY"的报错。改成单独一次
小查询（至多几十行：一个账号不可能同时任教几十个班）反而更稳。
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from enum import StrEnum
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ClassTeacherRole, MembershipRole
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.teaching import ClassStudent, ClassTeacher, Student, TeachingClass
from jianti_core.errors import DuplicateNameError, NotFoundError, StudentAccountLinkedError


@dataclass(frozen=True, slots=True)
class ClassSummaryRow:
    teaching_class: TeachingClass
    student_count: int
    my_role: ClassTeacherRole | None


@dataclass(frozen=True, slots=True)
class ClassStudentRow:
    student: Student
    seat_number: str | None


@dataclass(frozen=True, slots=True)
class StudentAccountRow:
    user_id: UUID
    display_name: str
    email: str | None
    linked_student_id: UUID | None


class ClassesRepository:
    def __init__(self, session: AsyncSession, tenant_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id

    # ── 读 ────────────────────────────────────────────────────────────────

    async def get(self, class_id: UUID) -> TeachingClass | None:
        return (
            await self._session.execute(
                select(TeachingClass).where(
                    TeachingClass.tenant_id == self._tenant_id, TeachingClass.id == class_id
                )
            )
        ).scalar_one_or_none()

    async def list_summaries(
        self, *, class_ids: Sequence[UUID] | None, include_archived: bool, user_id: UUID | None
    ) -> list[ClassSummaryRow]:
        """``class_ids=None`` 不按班级过滤（学校管理员看全部）；传一个序列（可以是空的）则

        只返回其中的班（教师传 ``taught_class_ids``）。
        """
        stmt = (
            select(TeachingClass, func.count(ClassStudent.student_id).label("student_count"))
            .outerjoin(ClassStudent, ClassStudent.class_id == TeachingClass.id)
            .where(TeachingClass.tenant_id == self._tenant_id)
            .group_by(TeachingClass.id)
            .order_by(TeachingClass.updated_at.desc())
        )
        if not include_archived:
            stmt = stmt.where(TeachingClass.archived.is_(False))
        if class_ids is not None:
            stmt = stmt.where(TeachingClass.id.in_(class_ids))
        rows = (await self._session.execute(stmt)).all()

        roles: dict[UUID, ClassTeacherRole] = {}
        if user_id is not None and rows:
            role_rows = await self._session.execute(
                select(ClassTeacher.class_id, ClassTeacher.role).where(
                    ClassTeacher.tenant_id == self._tenant_id, ClassTeacher.user_id == user_id
                )
            )
            roles = {row[0]: row[1] for row in role_rows.all()}

        return [
            ClassSummaryRow(teaching_class=row[0], student_count=row[1], my_role=roles.get(row[0].id))
            for row in rows
        ]

    async def list_students(self, class_id: UUID) -> list[ClassStudentRow]:
        stmt = (
            select(Student, ClassStudent.seat_number)
            .join(ClassStudent, ClassStudent.student_id == Student.id)
            .where(ClassStudent.tenant_id == self._tenant_id, ClassStudent.class_id == class_id)
            .order_by(Student.student_no)
        )
        rows = (await self._session.execute(stmt)).all()
        return [ClassStudentRow(student=row[0], seat_number=row[1]) for row in rows]

    async def get_student_in_class(
        self, *, class_id: UUID, student_id: UUID
    ) -> tuple[Student, str | None] | None:
        stmt = (
            select(Student, ClassStudent.seat_number)
            .join(ClassStudent, ClassStudent.student_id == Student.id)
            .where(
                Student.tenant_id == self._tenant_id,
                ClassStudent.tenant_id == self._tenant_id,
                ClassStudent.class_id == class_id,
                Student.id == student_id,
            )
        )
        row = (await self._session.execute(stmt)).first()
        return (row[0], row[1]) if row is not None else None

    async def list_student_accounts(self) -> list[StudentAccountRow]:
        stmt = (
            select(User.id, User.display_name, User.email, Student.id)
            .join(TenantMember, TenantMember.user_id == User.id)
            .outerjoin(Student, (Student.tenant_id == self._tenant_id) & (Student.user_id == User.id))
            .where(TenantMember.tenant_id == self._tenant_id, TenantMember.role == MembershipRole.STUDENT)
            .order_by(User.display_name)
        )
        rows = (await self._session.execute(stmt)).all()
        return [
            StudentAccountRow(user_id=row[0], display_name=row[1], email=row[2], linked_student_id=row[3])
            for row in rows
        ]

    async def get_user_display_name(self, user_id: UUID) -> str | None:
        user = await self._session.get(User, user_id)
        return user.display_name if user is not None else None

    async def get_user_brief(self, user_id: UUID) -> tuple[str, str | None] | None:
        """``(显示名, 邮箱)``；用户不存在 → ``None``。"""
        user = await self._session.get(User, user_id)
        return None if user is None else (user.display_name, user.email)

    async def get_teacher_role(self, *, class_id: UUID, user_id: UUID | None) -> ClassTeacherRole | None:
        """当前账号在这一个班的任教角色；不是这个班的任课教师（含学校管理员旁观）→ ``None``。"""
        if user_id is None:
            return None
        return (
            await self._session.execute(
                select(ClassTeacher.role).where(
                    ClassTeacher.tenant_id == self._tenant_id,
                    ClassTeacher.class_id == class_id,
                    ClassTeacher.user_id == user_id,
                )
            )
        ).scalar_one_or_none()

    # ── 写 ────────────────────────────────────────────────────────────────

    async def ensure_name_available(
        self, *, school_year: str, name: str, exclude_id: UUID | None = None
    ) -> None:
        """唯一约束是 ``UniqueConstraint(tenant_id, school_year, name)``——同学年内不能重名，

        不同学年可以重名（HTTP 契约 §4.1 原话）。
        """
        stmt = select(TeachingClass.id).where(
            TeachingClass.tenant_id == self._tenant_id,
            TeachingClass.school_year == school_year,
            TeachingClass.name == name,
        )
        if exclude_id is not None:
            stmt = stmt.where(TeachingClass.id != exclude_id)
        if (await self._session.execute(stmt.limit(1))).first() is not None:
            raise DuplicateNameError()

    async def create(
        self, *, name: str, grade: str, subject: str, school_year: str, created_by: UUID
    ) -> TeachingClass:
        """建班的教师自动成为该班 ``lead``（R21）。"""
        klass = TeachingClass(
            tenant_id=self._tenant_id, name=name, grade=grade, subject=subject, school_year=school_year
        )
        self._session.add(klass)
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise DuplicateNameError() from exc
        self._session.add(
            ClassTeacher(
                tenant_id=self._tenant_id,
                class_id=klass.id,
                user_id=created_by,
                role=ClassTeacherRole.LEAD,
            )
        )
        await self._session.flush()
        return klass

    async def update(
        self,
        klass: TeachingClass,
        *,
        name: str | None,
        grade: str | None,
        subject: str | None,
        school_year: str | None,
        archived: bool | None,
    ) -> TeachingClass:
        if name is not None:
            klass.name = name
        if grade is not None:
            klass.grade = grade
        if subject is not None:
            klass.subject = subject
        if school_year is not None:
            klass.school_year = school_year
        if archived is not None:
            klass.archived = archived
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise DuplicateNameError() from exc
        return klass

    async def get_student(self, student_id: UUID) -> Student | None:
        return (
            await self._session.execute(
                select(Student).where(Student.tenant_id == self._tenant_id, Student.id == student_id)
            )
        ).scalar_one_or_none()

    async def student_class_ids(self, student_id: UUID) -> frozenset[UUID]:
        """这名学生当前所在的全部班级（含已归档的班——归档班的作业历史同样挂在这条学生行上）。"""
        rows = await self._session.execute(
            select(ClassStudent.class_id).where(
                ClassStudent.tenant_id == self._tenant_id, ClassStudent.student_id == student_id
            )
        )
        return frozenset(rows.scalars())

    async def add_student(
        self,
        *,
        class_id: UUID,
        student_no: str,
        name: str,
        seat_number: str | None,
        may_rename: Callable[[frozenset[UUID]], bool],
    ) -> Student:
        """按 ``(tenant, studentNo)`` upsert 姓名（HTTP 契约 §4.1 原话）：同学号已在花名册里就

        复用那一条；没有就新建。已经在这个班了 → 409。

        复用时姓名不同：只有调用者管得到这名学生**现在所在的每一个班**（``may_rename`` 以那组班级 id 判定，
        由路由按 ``can_manage_student`` 给出）才改名；否则 409 ``duplicate_name``、什么都不写（终审 A-I2：
        不许一位老师借 upsert 改掉别的班花名册与报表里的名字）。姓名相同则只是加入本班。
        """
        student = (
            await self._session.execute(
                select(Student).where(Student.tenant_id == self._tenant_id, Student.student_no == student_no)
            )
        ).scalar_one_or_none()
        if student is None:
            student = Student(tenant_id=self._tenant_id, student_no=student_no, name=name)
            self._session.add(student)
            await self._session.flush()
        elif student.name != name:
            if not may_rename(await self.student_class_ids(student.id)):
                raise DuplicateNameError("学号已被其他班级的学生使用，姓名不一致", reason="name_mismatch")
            student.name = name

        already_in_class = (
            await self._session.execute(
                select(ClassStudent.student_id).where(
                    ClassStudent.tenant_id == self._tenant_id,
                    ClassStudent.class_id == class_id,
                    ClassStudent.student_id == student.id,
                )
            )
        ).first()
        if already_in_class is not None:
            raise DuplicateNameError("该学生已在本班", reason="duplicate_in_class")

        self._session.add(
            ClassStudent(
                tenant_id=self._tenant_id, class_id=class_id, student_id=student.id, seat_number=seat_number
            )
        )
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise DuplicateNameError("该学生已在本班", reason="duplicate_in_class") from exc
        return student

    async def remove_student(self, *, class_id: UUID, student_id: UUID) -> None:
        """只删 ``class_students`` 这一行（``students.id`` 不能删——``student_id`` RESTRICT，

        规格 §4.4）。
        """
        row = (
            await self._session.execute(
                select(ClassStudent).where(
                    ClassStudent.tenant_id == self._tenant_id,
                    ClassStudent.class_id == class_id,
                    ClassStudent.student_id == student_id,
                )
            )
        ).scalar_one_or_none()
        if row is None:
            raise NotFoundError()
        await self._session.delete(row)
        await self._session.flush()

    async def link_account(self, *, student: Student, user_id: UUID | None) -> Student:
        """``userId: null`` 解除关联；非空须是本租户 ``role=student`` 的成员（否则 404）且未关联

        其他学生行（否则 409 ``student_account_linked``，R17）。
        """
        if user_id is None:
            student.user_id = None
            await self._session.flush()
            return student

        member = (
            await self._session.execute(
                select(TenantMember.user_id).where(
                    TenantMember.tenant_id == self._tenant_id,
                    TenantMember.user_id == user_id,
                    TenantMember.role == MembershipRole.STUDENT,
                )
            )
        ).first()
        if member is None:
            raise NotFoundError()

        already_linked = (
            await self._session.execute(
                select(Student.id).where(
                    Student.tenant_id == self._tenant_id,
                    Student.user_id == user_id,
                    Student.id != student.id,
                )
            )
        ).first()
        if already_linked is not None:
            raise StudentAccountLinkedError()

        student.user_id = user_id
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise StudentAccountLinkedError() from exc
        return student


# ── 名册批量导入（阶段 14 C2）─────────────────────────────────────────────────


class RosterOutcome(StrEnum):
    CREATED = "created"  # 新建花名册行并入班
    JOINED = "joined"  # 已有花名册行（别的班 / 无班），本次加入本班
    UPDATED = "updated"  # 已在本班，座号（或经允许的姓名）有变化
    UNCHANGED = "unchanged"


@dataclass(frozen=True, slots=True)
class RosterSnapshotEntry:
    student: Student
    #: 这名学生当前所在的全部班级（含本班）。
    class_ids: frozenset[UUID]
    in_class: bool
    seat_number: str | None


_SNAPSHOT_CHUNK = 500


class RosterImportRepository(ClassesRepository):
    """``ClassesRepository`` 的名册导入扩展：批量快照 + 单行 upsert（``add_student`` 语义的非抛出版）。"""

    async def roster_snapshot(
        self, *, class_id: UUID, student_nos: Sequence[str]
    ) -> dict[str, RosterSnapshotEntry]:
        students: dict[UUID, Student] = {}
        for start in range(0, len(student_nos), _SNAPSHOT_CHUNK):
            chunk = student_nos[start : start + _SNAPSHOT_CHUNK]
            rows = await self._session.execute(
                select(Student).where(Student.tenant_id == self._tenant_id, Student.student_no.in_(chunk))
            )
            for student in rows.scalars():
                students[student.id] = student
        memberships: dict[UUID, dict[UUID, str | None]] = {}
        ids = list(students)
        for start in range(0, len(ids), _SNAPSHOT_CHUNK):
            chunk_ids = ids[start : start + _SNAPSHOT_CHUNK]
            rows = await self._session.execute(
                select(ClassStudent.student_id, ClassStudent.class_id, ClassStudent.seat_number).where(
                    ClassStudent.tenant_id == self._tenant_id, ClassStudent.student_id.in_(chunk_ids)
                )
            )
            for student_id, member_class_id, seat in rows.all():
                memberships.setdefault(student_id, {})[member_class_id] = seat
        snapshot: dict[str, RosterSnapshotEntry] = {}
        for student in students.values():
            classes = memberships.get(student.id, {})
            snapshot[student.student_no] = RosterSnapshotEntry(
                student=student,
                class_ids=frozenset(classes),
                in_class=class_id in classes,
                seat_number=classes.get(class_id),
            )
        return snapshot

    async def import_student(
        self,
        *,
        class_id: UUID,
        student_no: str,
        name: str,
        seat_number: str | None,
        may_rename: Callable[[frozenset[UUID]], bool],
    ) -> tuple[Student, RosterOutcome]:
        student = (
            await self._session.execute(
                select(Student).where(Student.tenant_id == self._tenant_id, Student.student_no == student_no)
            )
        ).scalar_one_or_none()
        created = student is None
        renamed = False
        if student is None:
            student = Student(tenant_id=self._tenant_id, student_no=student_no, name=name)
            self._session.add(student)
            await self._session.flush()
        elif student.name != name:
            if not may_rename(await self.student_class_ids(student.id)):
                raise DuplicateNameError(
                    "学号已被其他班级的学生使用，姓名不一致", reason="rename_not_allowed"
                )
            student.name = name
            renamed = True

        membership = (
            await self._session.execute(
                select(ClassStudent).where(
                    ClassStudent.tenant_id == self._tenant_id,
                    ClassStudent.class_id == class_id,
                    ClassStudent.student_id == student.id,
                )
            )
        ).scalar_one_or_none()
        if membership is not None:
            # 已在本班：只更新座号（CSV 座号为空则保持原值，不清空）。
            seat_changed = seat_number is not None and membership.seat_number != seat_number
            if seat_changed:
                membership.seat_number = seat_number
            await self._session.flush()
            return student, RosterOutcome.UPDATED if (seat_changed or renamed) else RosterOutcome.UNCHANGED

        self._session.add(
            ClassStudent(
                tenant_id=self._tenant_id, class_id=class_id, student_id=student.id, seat_number=seat_number
            )
        )
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise DuplicateNameError("该学生已在本班", reason="duplicate_in_class") from exc
        return student, RosterOutcome.CREATED if created else RosterOutcome.JOINED
