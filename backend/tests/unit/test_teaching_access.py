"""``jianti_domains.teaching.access``（docs/plan/13 R21）：「◐ 仅任教班级」的细粒度判断。

粗粒度门 ``require(Action.X)`` 先挡住矩阵里是 ``○`` 的角色；这里回答「够格之后，这个班 / 这份提交 /
这份报表具体能不能碰」——教师看任教集合，学校管理员按矩阵（班级管理 ●、看报表本校全部、不能批改 ○、
不能布置 ○），学生与平台运营一律 ``False``。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from jianti_core.types import Role, TenantContext
from jianti_domains.teaching.access import (
    can_assign_to,
    can_grade_submission,
    can_manage_class,
    can_manage_student,
    can_view_report,
)

CLASS_A = uuid4()
CLASS_B = uuid4()
CLASS_C = uuid4()
TAUGHT = frozenset({CLASS_A, CLASS_B})


def _ctx(role: Role) -> TenantContext:
    return TenantContext(tenant_id=uuid4(), role=role, user_id=uuid4())


# ── 教师：任教集合含 / 不含 ────────────────────────────────────────────


def test_teacher_manages_only_taught_classes() -> None:
    ctx = _ctx(Role.TEACHER)
    assert can_manage_class(ctx, taught_class_ids=TAUGHT, class_id=CLASS_A) is True
    assert can_manage_class(ctx, taught_class_ids=TAUGHT, class_id=CLASS_C) is False


def test_teacher_assigns_only_when_every_class_is_taught() -> None:
    ctx = _ctx(Role.TEACHER)
    assert can_assign_to(ctx, taught_class_ids=TAUGHT, class_ids=[CLASS_A, CLASS_B]) is True
    assert can_assign_to(ctx, taught_class_ids=TAUGHT, class_ids=[CLASS_A, CLASS_C]) is False


def test_teacher_cannot_assign_to_an_empty_class_list() -> None:
    assert can_assign_to(_ctx(Role.TEACHER), taught_class_ids=TAUGHT, class_ids=[]) is False


def test_teacher_grades_only_taught_class_submissions() -> None:
    ctx = _ctx(Role.TEACHER)
    assert can_grade_submission(ctx, taught_class_ids=TAUGHT, class_id=CLASS_B) is True
    assert can_grade_submission(ctx, taught_class_ids=TAUGHT, class_id=CLASS_C) is False


def test_teacher_views_report_when_teaching_at_least_one_assigned_class() -> None:
    ctx = _ctx(Role.TEACHER)
    assert (
        can_view_report(ctx, taught_class_ids=TAUGHT, assignment_class_ids=frozenset({CLASS_B, CLASS_C}))
        is True
    )
    assert can_view_report(ctx, taught_class_ids=TAUGHT, assignment_class_ids=frozenset({CLASS_C})) is False


def test_teacher_with_no_classes_can_do_nothing() -> None:
    ctx = _ctx(Role.TEACHER)
    empty: frozenset[UUID] = frozenset()
    assert can_manage_class(ctx, taught_class_ids=empty, class_id=CLASS_A) is False
    assert can_assign_to(ctx, taught_class_ids=empty, class_ids=[CLASS_A]) is False
    assert can_grade_submission(ctx, taught_class_ids=empty, class_id=CLASS_A) is False
    assert can_view_report(ctx, taught_class_ids=empty, assignment_class_ids=frozenset({CLASS_A})) is False


# ── 学校管理员：报表 True、批改 False ─────────────────────────────────


def test_school_admin_views_every_report_in_the_school() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN)
    assert (
        can_view_report(ctx, taught_class_ids=frozenset(), assignment_class_ids=frozenset({CLASS_C})) is True
    )


def test_school_admin_cannot_grade_even_if_listed_as_teacher() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN)
    assert can_grade_submission(ctx, taught_class_ids=frozenset(), class_id=CLASS_C) is False
    assert can_grade_submission(ctx, taught_class_ids=TAUGHT, class_id=CLASS_A) is False


def test_school_admin_cannot_assign() -> None:
    """``ASSIGNMENT_CREATE`` 学校管理员是 ``○``。"""
    ctx = _ctx(Role.SCHOOL_ADMIN)
    assert can_assign_to(ctx, taught_class_ids=TAUGHT, class_ids=[CLASS_A]) is False


def test_school_admin_manages_every_class() -> None:
    """``CLASS_MANAGE`` 学校管理员是 ``●``（本阶段只开放教师界面，规则本身按矩阵写）。"""
    ctx = _ctx(Role.SCHOOL_ADMIN)
    assert can_manage_class(ctx, taught_class_ids=frozenset(), class_id=CLASS_C) is True


# ── 管一名学生的花名册行：要管得到它所在的每一个班（终审 A-I2）────────


def test_teacher_manages_student_only_when_teaching_every_enrolled_class() -> None:
    ctx = _ctx(Role.TEACHER)
    assert can_manage_student(ctx, taught_class_ids=TAUGHT, student_class_ids=frozenset({CLASS_A})) is True
    assert (
        can_manage_student(ctx, taught_class_ids=TAUGHT, student_class_ids=frozenset({CLASS_A, CLASS_B}))
        is True
    )
    assert (
        can_manage_student(ctx, taught_class_ids=TAUGHT, student_class_ids=frozenset({CLASS_A, CLASS_C}))
        is False
    )


def test_student_in_no_class_is_manageable_by_any_teacher() -> None:
    """不在任何班里的花名册行没有「别人的班」可保护（与 ``all()`` 的空集语义一致）。"""
    assert can_manage_student(_ctx(Role.TEACHER), taught_class_ids=frozenset(), student_class_ids=frozenset())


def test_school_admin_manages_every_student() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN)
    assert (
        can_manage_student(ctx, taught_class_ids=frozenset(), student_class_ids=frozenset({CLASS_C})) is True
    )


# ── 学生 / 平台运营：全 False ─────────────────────────────────────────


@pytest.mark.parametrize("role", [Role.STUDENT, Role.PLATFORM_ADMIN])
def test_student_and_platform_admin_get_false_everywhere(role: Role) -> None:
    ctx = _ctx(role)
    assert can_manage_class(ctx, taught_class_ids=TAUGHT, class_id=CLASS_A) is False
    assert can_manage_student(ctx, taught_class_ids=TAUGHT, student_class_ids=frozenset({CLASS_A})) is False
    assert can_assign_to(ctx, taught_class_ids=TAUGHT, class_ids=[CLASS_A]) is False
    assert can_grade_submission(ctx, taught_class_ids=TAUGHT, class_id=CLASS_A) is False
    assert can_view_report(ctx, taught_class_ids=TAUGHT, assignment_class_ids=frozenset({CLASS_A})) is False
