"""``/classes``：教师班级管理——建班、改班、看班、增删学生、关联学生账号（docs/plan/13 Task 3）。

粗粒度门 ``Action.CLASS_MANAGE``（教师 ◐ 仅任教班级，学校管理员 ● 全部班级，学生 ○——见
``jianti_domains.identity.policy``）；资源级判断（"这个班具体是不是我任教的"）用
``jianti_domains.teaching.access.can_manage_class``，需要的 ``taught_class_ids`` 由
``jianti_adapters.teaching.students.taught_class_ids`` 查 ``class_teachers`` 取得。

``GET /classes/student-accounts`` 是字面量路径，**必须**注册在 ``GET /classes/{class_id}`` 之前
——FastAPI 按注册顺序匹配，反过来的话 "student-accounts" 会先落进 ``{class_id}`` 段被当成
非法 UUID 解析，永远走不到真正的处理函数。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ClassTeacherRole
from jianti_adapters.db.models.teaching import Student, TeachingClass
from jianti_adapters.teaching.classes_repository import ClassesRepository, ClassSummaryRow
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.deps import get_session, require
from jianti_api.teaching_schemas import (
    AddClassStudentRequest,
    ClassCreateRequest,
    ClassDetailOut,
    ClassStudentAccountOut,
    ClassStudentOut,
    ClassSummaryOut,
    ClassUpdateRequest,
    LinkStudentAccountRequest,
    StudentAccountOut,
)
from jianti_core.errors import NotFoundError, UnauthenticatedError
from jianti_core.types import Role, TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.teaching.access import can_manage_class

router = APIRouter(prefix="/classes", tags=["classes"])


def _summary_out(row: ClassSummaryRow) -> ClassSummaryOut:
    klass = row.teaching_class
    return ClassSummaryOut(
        id=klass.id,
        name=klass.name,
        grade=klass.grade,
        subject=klass.subject,
        school_year=klass.school_year,
        archived=klass.archived,
        student_count=row.student_count,
        my_role=row.my_role.value if row.my_role is not None else None,
    )


async def _student_out(
    repo: ClassesRepository, student: Student, seat_number: str | None
) -> ClassStudentOut:
    account = None
    if student.user_id is not None:
        display_name = await repo.get_user_display_name(student.user_id)
        if display_name is not None:
            account = ClassStudentAccountOut(user_id=student.user_id, display_name=display_name)
    return ClassStudentOut(
        id=student.id,
        student_no=student.student_no,
        name=student.name,
        seat_number=seat_number,
        account=account,
    )


async def _ensure_can_manage(
    session: AsyncSession, ctx: TenantContext, *, class_id: UUID
) -> frozenset[UUID]:
    """粗粒度门已经在 ``require(Action.CLASS_MANAGE)`` 挡过；这里补资源级判断——

    教师只能碰自己任教的那个班，学校管理员放行全部（``can_manage_class``）。不通过一律 404
    （越权与不存在同一响应，见 backend/CLAUDE.md 全局硬规则）。
    """
    ids = await taught_class_ids(session, ctx)
    if not can_manage_class(ctx, taught_class_ids=ids, class_id=class_id):
        raise NotFoundError()
    return ids


async def _get_class_or_404(repo: ClassesRepository, class_id: UUID) -> TeachingClass:
    klass = await repo.get(class_id)
    if klass is None:
        raise NotFoundError()
    return klass


@router.get(
    "/student-accounts",
    response_model=list[StudentAccountOut],
    operation_id="listStudentAccounts",
    summary="本租户可关联的学生账号（role=student 的成员）",
)
async def list_student_accounts(
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[StudentAccountOut]:
    repo = ClassesRepository(session, ctx.tenant_id)
    accounts = await repo.list_student_accounts()
    return [
        StudentAccountOut(
            user_id=row.user_id,
            display_name=row.display_name,
            email=row.email,
            linked_student_id=row.linked_student_id,
        )
        for row in accounts
    ]


@router.get(
    "",
    response_model=list[ClassSummaryOut],
    operation_id="listClasses",
    summary="班级列表（教师只看任教班级，学校管理员看全部）",
)
async def list_classes(
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    include_archived: Annotated[bool, Query(alias="includeArchived")] = False,
) -> list[ClassSummaryOut]:
    class_ids: list[UUID] | None = None
    if ctx.role is Role.TEACHER:
        class_ids = list(await taught_class_ids(session, ctx))
    # 学校管理员（CLASS_MANAGE ●，R21）不按任教班级过滤，看本租户全部班级。
    repo = ClassesRepository(session, ctx.tenant_id)
    rows = await repo.list_summaries(
        class_ids=class_ids, include_archived=include_archived, user_id=ctx.user_id
    )
    return [_summary_out(row) for row in rows]


@router.post(
    "",
    response_model=ClassSummaryOut,
    status_code=201,
    operation_id="createClass",
    summary="建班（创建者自动成为 lead）",
)
async def create_class(
    payload: ClassCreateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ClassSummaryOut:
    repo = ClassesRepository(session, ctx.tenant_id)
    await repo.ensure_name_available(school_year=payload.school_year, name=payload.name)
    if ctx.user_id is None:
        # HTTP 请求经 current_tenant 解析，恒有登录用户；这里只是让类型检查器满意，
        # 真正没有 user_id 的只有 worker 上下文（不会打到这个端点）。
        raise UnauthenticatedError()
    klass = await repo.create(
        name=payload.name,
        grade=payload.grade,
        subject=payload.subject,
        school_year=payload.school_year,
        created_by=ctx.user_id,
    )
    # 建班的教师自动成为 lead（ClassesRepository.create 已落库），新班还没有学生。
    return _summary_out(
        ClassSummaryRow(teaching_class=klass, student_count=0, my_role=ClassTeacherRole.LEAD)
    )


@router.get(
    "/{class_id}",
    response_model=ClassDetailOut,
    operation_id="getClass",
    summary="班级详情（含学生名单）",
)
async def get_class(
    class_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ClassDetailOut:
    await _ensure_can_manage(session, ctx, class_id=class_id)
    repo = ClassesRepository(session, ctx.tenant_id)
    klass = await _get_class_or_404(repo, class_id)
    rows = await repo.list_students(class_id)
    students = [await _student_out(repo, row.student, row.seat_number) for row in rows]
    my_role = await repo.get_teacher_role(class_id=class_id, user_id=ctx.user_id)
    summary = _summary_out(
        ClassSummaryRow(teaching_class=klass, student_count=len(students), my_role=my_role)
    )
    return ClassDetailOut(**summary.model_dump(), students=students)


@router.patch(
    "/{class_id}",
    response_model=ClassSummaryOut,
    operation_id="updateClass",
    summary="改班（改名 / 改年级学科学年 / 归档还原）",
)
async def update_class(
    class_id: UUID,
    payload: ClassUpdateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ClassSummaryOut:
    await _ensure_can_manage(session, ctx, class_id=class_id)
    repo = ClassesRepository(session, ctx.tenant_id)
    klass = await _get_class_or_404(repo, class_id)

    new_name = payload.name if payload.name is not None else klass.name
    new_school_year = payload.school_year if payload.school_year is not None else klass.school_year
    if payload.name is not None or payload.school_year is not None:
        await repo.ensure_name_available(school_year=new_school_year, name=new_name, exclude_id=class_id)

    klass = await repo.update(
        klass,
        name=payload.name,
        grade=payload.grade,
        subject=payload.subject,
        school_year=payload.school_year,
        archived=payload.archived,
    )
    my_role = await repo.get_teacher_role(class_id=class_id, user_id=ctx.user_id)
    student_count = len(await repo.list_students(class_id))
    return _summary_out(
        ClassSummaryRow(teaching_class=klass, student_count=student_count, my_role=my_role)
    )


@router.post(
    "/{class_id}/students",
    response_model=ClassStudentOut,
    status_code=201,
    operation_id="addClassStudent",
    summary="加学生（按学号 upsert 花名册行，已在班 409）",
)
async def add_class_student(
    class_id: UUID,
    payload: AddClassStudentRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ClassStudentOut:
    await _ensure_can_manage(session, ctx, class_id=class_id)
    repo = ClassesRepository(session, ctx.tenant_id)
    await _get_class_or_404(repo, class_id)
    student = await repo.add_student(
        class_id=class_id, student_no=payload.student_no, name=payload.name, seat_number=payload.seat_number
    )
    return await _student_out(repo, student, payload.seat_number)


@router.delete(
    "/{class_id}/students/{student_id}",
    status_code=204,
    operation_id="removeClassStudent",
    summary="移除学生（只删班级关系，花名册行保留）",
)
async def remove_class_student(
    class_id: UUID,
    student_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    await _ensure_can_manage(session, ctx, class_id=class_id)
    repo = ClassesRepository(session, ctx.tenant_id)
    await _get_class_or_404(repo, class_id)
    await repo.remove_student(class_id=class_id, student_id=student_id)


@router.put(
    "/{class_id}/students/{student_id}/account",
    response_model=ClassStudentOut,
    operation_id="linkStudentAccount",
    summary="关联 / 解除学生账号",
)
async def link_student_account(
    class_id: UUID,
    student_id: UUID,
    payload: LinkStudentAccountRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.CLASS_MANAGE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ClassStudentOut:
    await _ensure_can_manage(session, ctx, class_id=class_id)
    repo = ClassesRepository(session, ctx.tenant_id)
    await _get_class_or_404(repo, class_id)
    found = await repo.get_student_in_class(class_id=class_id, student_id=student_id)
    if found is None:
        raise NotFoundError()
    student, seat_number = found
    student = await repo.link_account(student=student, user_id=payload.user_id)
    return await _student_out(repo, student, seat_number)
