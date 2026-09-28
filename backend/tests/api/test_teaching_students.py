"""``jianti_adapters.teaching.students``（docs/plan/13 R17/R21）+ 13 阶段 api 测试基建的自检。

「当前学生」按 ``(tenant_id, user_id)`` 解析（找不到 → 列表为空、单个资源 404 ``student_not_linked``）；
「任教班级」按 ``class_teachers.user_id`` 取。两者都按 ``ctx.tenant_id`` 过滤——跨租户永远查不到。
顺带钉住 ``seeded_student`` / ``seeded_second_student`` / ``seeded_class`` 三个夹具的形状，后续任务的
api 测试都建在它们上面。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import ClassStudent, TeachingClass
from jianti_adapters.teaching.mistakes_repository import apply_mistake_outcomes
from jianti_adapters.teaching.students import (
    require_current_student,
    resolve_current_student,
    taught_class_ids,
)
from jianti_core.errors import StudentNotLinkedError
from jianti_core.time import now
from jianti_core.types import Role, TenantContext
from jianti_domains.enums import MistakeSource
from tests.api.conftest import SeededStudent, SeededTeacher


def _ctx(tenant_id: UUID, role: Role, user_id: UUID | None) -> TenantContext:
    return TenantContext(tenant_id=tenant_id, role=role, user_id=user_id)


async def test_resolve_current_student_finds_the_linked_row(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    ctx = _ctx(seeded_teacher.home_tenant.id, Role.STUDENT, seeded_student.user.id)
    async with session_factory() as session:
        found = await resolve_current_student(session, ctx)
        required = await require_current_student(session, ctx)
    assert found is not None
    assert found.id == seeded_student.student.id
    assert required.id == seeded_student.student.id


async def test_unlinked_account_resolves_to_none_and_require_is_student_not_linked(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    ctx = _ctx(seeded_teacher.home_tenant.id, Role.STUDENT, uuid4())
    async with session_factory() as session:
        assert await resolve_current_student(session, ctx) is None
        with pytest.raises(StudentNotLinkedError):
            await require_current_student(session, ctx)


async def test_current_student_is_scoped_to_the_tenant(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    """同一个账号换个租户上下文——查不到（跨租户一律当作没有）。"""
    ctx = _ctx(seeded_teacher.other_tenant.id, Role.STUDENT, seeded_student.user.id)
    async with session_factory() as session:
        assert await resolve_current_student(session, ctx) is None


async def test_worker_context_without_user_resolves_nothing(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
) -> None:
    ctx = _ctx(seeded_teacher.home_tenant.id, Role.TEACHER, None)
    async with session_factory() as session:
        assert await resolve_current_student(session, ctx) is None
        assert await taught_class_ids(session, ctx) == frozenset()


async def test_taught_class_ids_lists_the_seeded_class_for_its_teacher_only(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
) -> None:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        assert await taught_class_ids(session, _ctx(home, Role.TEACHER, seeded_teacher.user.id)) == frozenset(
            {seeded_class.id}
        )
        assert (
            await taught_class_ids(session, _ctx(home, Role.TEACHER, seeded_second_teacher.id)) == frozenset()
        )
        other = _ctx(seeded_teacher.other_tenant.id, Role.TEACHER, seeded_teacher.user.id)
        assert await taught_class_ids(session, other) == frozenset()


async def test_seeded_class_contains_only_the_first_student(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
) -> None:
    async with session_factory() as session:
        members = (
            (
                await session.execute(
                    select(ClassStudent.student_id).where(ClassStudent.class_id == seeded_class.id)
                )
            )
            .scalars()
            .all()
        )
    assert members == [seeded_student.student.id]
    assert seeded_second_student.student.user_id == seeded_second_student.user.id
    assert seeded_second_student.student.id != seeded_student.student.id


async def test_seeded_student_token_authenticates_as_a_student_member(
    client: AsyncClient, seeded_teacher: SeededTeacher, seeded_student: SeededStudent
) -> None:
    response = await client.get("/auth/me", headers={"Authorization": f"Bearer {seeded_student.token}"})
    assert response.status_code == 200
    tenants = response.json()["tenants"]
    assert [(t["tenantId"], t["role"]) for t in tenants] == [(str(seeded_teacher.home_tenant.id), "student")]


async def test_apply_mistake_outcomes_accepts_the_frozen_signature(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    """签名冻结（Task 7 的发布按这个签名调用）：调用不报错、返回 None。

    入本规则见 test_student_mistakes.py。
    """
    async with session_factory() as session:
        result = await apply_mistake_outcomes(
            session,
            tenant_id=seeded_teacher.home_tenant.id,
            student_id=seeded_student.student.id,
            outcomes=[(uuid4(), Decimal("1"), Decimal("5"))],
            source=MistakeSource.ASSIGNMENT,
            source_id=uuid4(),
            now=now(),
        )
    assert result is None
