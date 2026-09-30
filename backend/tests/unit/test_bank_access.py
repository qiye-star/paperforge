"""``jianti_domains.bank.access.can_delete_question``（docs/rebuild/11 R3）：教师只能删自己创建

的题，学校管理员只能删校本题库（``visibility = school``）的题，其余角色一律 ``False``——粗粒度门
``require(Action.QUESTION_DELETE)`` 已经把学生、平台运营挡在外面，这里的 ``False`` 只是防御。
"""

from __future__ import annotations

from uuid import UUID, uuid4

from jianti_core.types import Role, TenantContext
from jianti_domains.bank.access import can_delete_question
from jianti_domains.enums import QuestionVisibility


def _ctx(role: Role, user_id: UUID | None) -> TenantContext:
    return TenantContext(tenant_id=uuid4(), role=role, user_id=user_id)


def test_teacher_can_delete_own_question() -> None:
    user_id = uuid4()
    ctx = _ctx(Role.TEACHER, user_id)
    assert can_delete_question(ctx, created_by=user_id, visibility=QuestionVisibility.PRIVATE) is True


def test_teacher_cannot_delete_a_colleagues_question() -> None:
    ctx = _ctx(Role.TEACHER, uuid4())
    assert can_delete_question(ctx, created_by=uuid4(), visibility=QuestionVisibility.PRIVATE) is False


def test_teacher_cannot_delete_when_created_by_is_missing() -> None:
    """调用方传入的是有效创建者（题目自己的 ``created_by``，为空则是所属文档的上传者，见

    ``access.py`` 模块 docstring）。这里的 ``None`` 因此只对应两条外键都是 ``NULL`` 的情形
    ——题目自己没有创建者，它所属文档的上传者账号也已经被删除——教师的身份再也对不上任何
    一边，一律拒绝。
    """
    ctx = _ctx(Role.TEACHER, uuid4())
    assert can_delete_question(ctx, created_by=None, visibility=QuestionVisibility.PRIVATE) is False


def test_school_admin_can_delete_school_visibility_regardless_of_creator() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN, uuid4())
    assert can_delete_question(ctx, created_by=uuid4(), visibility=QuestionVisibility.SCHOOL) is True


def test_school_admin_cannot_delete_private_or_public_questions() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN, uuid4())
    assert can_delete_question(ctx, created_by=uuid4(), visibility=QuestionVisibility.PRIVATE) is False
    assert can_delete_question(ctx, created_by=uuid4(), visibility=QuestionVisibility.PUBLIC) is False


def test_other_roles_are_always_denied() -> None:
    """粗粒度门已经把这两个角色挡在 ``QUESTION_DELETE`` 之外——这里只是确认没有遗漏的口子。"""
    for role in (Role.PLATFORM_ADMIN, Role.STUDENT):
        ctx = _ctx(role, uuid4())
        assert can_delete_question(ctx, created_by=ctx.user_id, visibility=QuestionVisibility.SCHOOL) is False


def test_public_questions_are_never_deletable_by_tenants() -> None:
    """阶段 14 D1：平台公共题只能下架，任何租户角色都删不了——即使「创建者」恰好对得上。"""
    for role in (Role.TEACHER, Role.SCHOOL_ADMIN):
        ctx = _ctx(role, uuid4())
        assert can_delete_question(ctx, created_by=ctx.user_id, visibility=QuestionVisibility.PUBLIC) is False
