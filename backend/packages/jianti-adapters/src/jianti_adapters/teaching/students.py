"""「当前学生」与「任教班级」的解析（docs/plan/13 R17/R21，§4.4）。

学生端**所有**查询都经 ``resolve_current_student`` / ``require_current_student`` 带上
``students.user_id = ctx.user_id`` 约束；教师端所有提交查询都经 ``taught_class_ids`` 带上「任教班级」约束
（``class_teachers``）。两者都按 ``ctx.tenant_id`` 过滤——跨租户永远查不到，调用方据此一律 404。

``students.user_id`` 在一个租户里唯一（部分唯一索引 ``uq_students_tenant_id_user_id``，迁移 0017），所以
「当前学生」要么恰好一条、要么没有。``ctx.user_id`` 为空（worker 上下文）时直接当作没有。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import ClassTeacher, Student
from jianti_core.errors import StudentNotLinkedError
from jianti_core.types import TenantContext


async def resolve_current_student(session: AsyncSession, ctx: TenantContext) -> Student | None:
    """当前账号在当前租户关联的学生档案；没有关联返回 ``None``（学生端列表据此返回空）。"""
    if ctx.user_id is None:
        return None
    return (
        await session.execute(
            select(Student).where(Student.tenant_id == ctx.tenant_id, Student.user_id == ctx.user_id)
        )
    ).scalar_one_or_none()


async def require_current_student(session: AsyncSession, ctx: TenantContext) -> Student:
    """同上，找不到抛 ``StudentNotLinkedError``（404 ``student_not_linked``，学生端单个资源用）。"""
    student = await resolve_current_student(session, ctx)
    if student is None:
        raise StudentNotLinkedError()
    return student


async def taught_class_ids(session: AsyncSession, ctx: TenantContext) -> frozenset[UUID]:
    """当前账号在当前租户任教（``class_teachers``，lead 与 assistant 都算）的班级 id。"""
    if ctx.user_id is None:
        return frozenset()
    rows = await session.execute(
        select(ClassTeacher.class_id).where(
            ClassTeacher.tenant_id == ctx.tenant_id, ClassTeacher.user_id == ctx.user_id
        )
    )
    return frozenset(rows.scalars().all())
