"""班级 / 作业 / 批改 / 报表的细粒度（``◐`` 仅任教班级）访问规则（docs/plan/13 R21）。

粗粒度门 ``require(Action.X)``（``jianti_domains.identity.policy``）先按矩阵挡掉 ``○`` 的角色；本模块只回答
「够格之后，这个班 / 这批班 / 这份提交 / 这份报表具体能不能碰」。与 ``bank/access.py`` 同一个形状：纯函数、
零 IO，只需要 ``jianti_core.types`` 的 ``Role``/``TenantContext``（domain-isolation 契约不许
import ``identity``）。调用方负责查出 ``taught_class_ids``（由
``jianti_adapters.teaching.students.taught_class_ids`` 取 ``class_teachers`` 里 ``user_id = ctx.user_id``
的班）并传进来。

按 01 §3.2/§3.3 矩阵：

- ``CLASS_MANAGE``：教师 ◐（任教班级），学校管理员 ●；动一条**花名册行本身**（改名、改关联账号）时
  ◐ 的范围是「这名学生所在的每一个班」（``can_manage_student``，终审 A-I2）——一名学生可以同时在几位老师的
  班里，只任教其中一个班不够格替别的班改这名学生；
- ``ASSIGNMENT_CREATE``：只有教师 ◐——**每一个**目标班都必须任教，否则整批拒绝（空列表也拒绝）；
- ``SUBMISSION_GRADE``：只有教师 ◐；学校管理员是 ○（与 05 §4 的 can_grade 示例相反，以 01 为准）；
- 报表（``SUBMISSION_VIEW_OTHERS``）：教师与作业的班级交集非空即可；学校管理员 ◐「仅本校统计」——
  租户已由 ``current_tenant`` 校验，本校全部作业都能看。

学生、平台运营一律 ``False``——粗粒度门已经挡住，这里只是防御性兜底。
"""

from __future__ import annotations

from collections.abc import Sequence
from collections.abc import Set as AbstractSet
from uuid import UUID

from jianti_core.types import Role, TenantContext


def can_manage_class(ctx: TenantContext, *, taught_class_ids: AbstractSet[UUID], class_id: UUID) -> bool:
    if ctx.role is Role.TEACHER:
        return class_id in taught_class_ids
    return ctx.role is Role.SCHOOL_ADMIN


def can_manage_student(
    ctx: TenantContext, *, taught_class_ids: AbstractSet[UUID], student_class_ids: AbstractSet[UUID]
) -> bool:
    """能不能改一条花名册行本身（姓名、关联的账号）：教师要任教它所在的**每一个**班，学校管理员全部。

    学生行按学号在租户内唯一、被所有班共用，``submissions`` 挂在它上面——改它的账号关联等于把它在**所有**
    班的作业历史转给另一个账号，所以不能只看「我任教的这个班」。不在任何班里的行（空集）任何教师都能改。
    """
    if ctx.role is Role.TEACHER:
        return student_class_ids <= taught_class_ids
    return ctx.role is Role.SCHOOL_ADMIN


def can_assign_to(
    ctx: TenantContext, *, taught_class_ids: AbstractSet[UUID], class_ids: Sequence[UUID]
) -> bool:
    if ctx.role is not Role.TEACHER or not class_ids:
        return False
    return all(class_id in taught_class_ids for class_id in class_ids)


def can_grade_submission(ctx: TenantContext, *, taught_class_ids: AbstractSet[UUID], class_id: UUID) -> bool:
    return ctx.role is Role.TEACHER and class_id in taught_class_ids


def can_view_report(
    ctx: TenantContext, *, taught_class_ids: AbstractSet[UUID], assignment_class_ids: AbstractSet[UUID]
) -> bool:
    """教师：交集非空；学校管理员：True（R21）；其余 False。"""
    if ctx.role is Role.TEACHER:
        return not taught_class_ids.isdisjoint(assignment_class_ids)
    return ctx.role is Role.SCHOOL_ADMIN
