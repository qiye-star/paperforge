"""模型配置/用量访问规则的黄金测试。对照 `docs/rebuild/01` §3.3 给

``MODEL_KEY_CONFIGURE``/``USAGE_VIEW`` 两行的注释："学校管理员：● 校级　教师：◐ 个人级"。
最容易漏掉的一格是"校管不能动别人的 personal 行"——那一行装的是教师自己的 API Key，
"校级"权限不等于"全校所有个人配置随便改"。
"""

from __future__ import annotations

from uuid import UUID, uuid4

from jianti_core.types import Role, TenantContext
from jianti_domains.billing.access import (
    ProfileOwnership,
    allowed_scopes_for_create,
    can_be_tenant_default,
    can_manage_profile,
    can_set_tenant_default,
    can_view_profile,
    usage_visibility,
)
from jianti_domains.model_calls import ModelProfileScope

_TENANT_ID = uuid4()
_SCHOOL_ADMIN_ID = uuid4()
_TEACHER_ID = uuid4()
_OTHER_TEACHER_ID = uuid4()


def _ctx(role: Role, user_id: UUID) -> TenantContext:
    return TenantContext(tenant_id=_TENANT_ID, role=role, user_id=user_id)


def _profile(scope: ModelProfileScope, created_by: UUID | None = None) -> ProfileOwnership:
    return ProfileOwnership(tenant_id=_TENANT_ID, scope=scope, created_by=created_by)


# ── can_manage_profile：核心规则表 ────────────────────────────────────────


def test_school_admin_can_manage_tenant_scope_profile() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN, _SCHOOL_ADMIN_ID)
    profile = _profile(ModelProfileScope.TENANT)
    assert can_manage_profile(ctx, profile) is True


def test_school_admin_can_manage_own_personal_profile() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN, _SCHOOL_ADMIN_ID)
    profile = _profile(ModelProfileScope.PERSONAL, created_by=_SCHOOL_ADMIN_ID)
    assert can_manage_profile(ctx, profile) is True


def test_school_admin_cannot_manage_another_teachers_personal_profile() -> None:
    """核心不变量：校级权限不是"全校所有个人配置都能改"。"""
    ctx = _ctx(Role.SCHOOL_ADMIN, _SCHOOL_ADMIN_ID)
    profile = _profile(ModelProfileScope.PERSONAL, created_by=_TEACHER_ID)
    assert can_manage_profile(ctx, profile) is False


def test_school_admin_cannot_manage_platform_scope_profile() -> None:
    ctx = _ctx(Role.SCHOOL_ADMIN, _SCHOOL_ADMIN_ID)
    profile = _profile(ModelProfileScope.PLATFORM)
    assert can_manage_profile(ctx, profile) is False


def test_teacher_can_manage_own_personal_profile() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    profile = _profile(ModelProfileScope.PERSONAL, created_by=_TEACHER_ID)
    assert can_manage_profile(ctx, profile) is True


def test_teacher_cannot_manage_another_teachers_personal_profile() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    profile = _profile(ModelProfileScope.PERSONAL, created_by=_OTHER_TEACHER_ID)
    assert can_manage_profile(ctx, profile) is False


def test_teacher_cannot_manage_tenant_scope_profile() -> None:
    """教师是"个人级"，校级配置不归他管——即便他能看到（``can_view_profile``）。"""
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    profile = _profile(ModelProfileScope.TENANT)
    assert can_manage_profile(ctx, profile) is False


def test_teacher_cannot_manage_platform_scope_profile() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    profile = _profile(ModelProfileScope.PLATFORM)
    assert can_manage_profile(ctx, profile) is False


def test_student_cannot_manage_anything() -> None:
    ctx = _ctx(Role.STUDENT, uuid4())
    for scope in ModelProfileScope:
        assert can_manage_profile(ctx, _profile(scope, created_by=None)) is False


# ── can_view_profile：只读可见性比可管理性宽 ─────────────────────────────


def test_platform_and_tenant_scope_are_visible_to_everyone_in_tenant() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    assert can_view_profile(ctx, _profile(ModelProfileScope.PLATFORM)) is True
    assert can_view_profile(ctx, _profile(ModelProfileScope.TENANT)) is True


def test_teacher_cannot_view_another_teachers_personal_profile() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    profile = _profile(ModelProfileScope.PERSONAL, created_by=_OTHER_TEACHER_ID)
    assert can_view_profile(ctx, profile) is False


def test_teacher_can_view_own_personal_profile() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    profile = _profile(ModelProfileScope.PERSONAL, created_by=_TEACHER_ID)
    assert can_view_profile(ctx, profile) is True


# ── allowed_scopes_for_create ─────────────────────────────────────────────


def test_school_admin_can_create_tenant_or_personal_scope() -> None:
    assert allowed_scopes_for_create(Role.SCHOOL_ADMIN) == {
        ModelProfileScope.TENANT,
        ModelProfileScope.PERSONAL,
    }


def test_teacher_can_only_create_personal_scope() -> None:
    assert allowed_scopes_for_create(Role.TEACHER) == {ModelProfileScope.PERSONAL}


def test_platform_scope_is_never_creatable_via_this_function() -> None:
    """platform scope 只能走 ``/platform/model-profiles``（运营专用），业务池角色

    的创建路径不该有这个选项。
    """
    for role in (Role.SCHOOL_ADMIN, Role.TEACHER, Role.STUDENT):
        assert ModelProfileScope.PLATFORM not in allowed_scopes_for_create(role)


def test_student_has_no_creatable_scopes() -> None:
    assert allowed_scopes_for_create(Role.STUDENT) == frozenset()


# ── usage_visibility：◐ 的落地 ────────────────────────────────────────────


def test_teacher_usage_visibility_is_restricted_to_own_user_id() -> None:
    ctx = _ctx(Role.TEACHER, _TEACHER_ID)
    visibility = usage_visibility(ctx)
    assert visibility.user_id == _TEACHER_ID


def test_school_admin_usage_visibility_is_unrestricted() -> None:
    """校管是"● 本校"——不按 user_id 过滤，看得到整租户的用量。"""
    ctx = _ctx(Role.SCHOOL_ADMIN, _SCHOOL_ADMIN_ID)
    assert usage_visibility(ctx).user_id is None


def test_platform_admin_usage_visibility_is_unrestricted() -> None:
    ctx = _ctx(Role.PLATFORM_ADMIN, uuid4())
    assert usage_visibility(ctx).user_id is None


# ── 全校默认模型（docs/rebuild/10c §2.4）：只有校管能设，且只能指向本校共享/平台配置 ─────


def test_only_school_admin_can_set_tenant_default() -> None:
    assert can_set_tenant_default(_ctx(Role.SCHOOL_ADMIN, _SCHOOL_ADMIN_ID)) is True
    assert can_set_tenant_default(_ctx(Role.TEACHER, _TEACHER_ID)) is False
    assert can_set_tenant_default(_ctx(Role.STUDENT, _TEACHER_ID)) is False


def test_tenant_default_must_be_tenant_or_platform_scope() -> None:
    assert can_be_tenant_default(_profile(ModelProfileScope.TENANT)) is True
    assert can_be_tenant_default(_profile(ModelProfileScope.PLATFORM)) is True
    assert can_be_tenant_default(_profile(ModelProfileScope.PERSONAL, _SCHOOL_ADMIN_ID)) is False
