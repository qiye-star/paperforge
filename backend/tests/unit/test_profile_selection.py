"""``select_profile`` 的三级优先序（07 §3.1）与 10c 的补丁：租户默认指向个人配置时忽略。

存量数据里可能已经有指向个人配置的租户默认（10c 之前教师能随意设），解析时不能让它生效。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from jianti_core.errors import ModelNotConfiguredError, ModelProfileDisabledError
from jianti_domains.billing.profiles import ProfileCandidate, select_profile
from jianti_domains.model_calls import ModelProfileScope


def _candidate(
    scope: ModelProfileScope, *, enabled: bool = True, is_multimodal: bool = True
) -> ProfileCandidate:
    return ProfileCandidate(id=uuid4(), scope=scope, enabled=enabled, is_multimodal=is_multimodal)


def test_requested_id_wins() -> None:
    tenant = _candidate(ModelProfileScope.TENANT)
    personal = _candidate(ModelProfileScope.PERSONAL)
    chosen = select_profile([tenant, personal], requested_id=personal.id, tenant_default_id=tenant.id)
    assert chosen is personal


def test_requested_disabled_profile_is_rejected() -> None:
    personal = _candidate(ModelProfileScope.PERSONAL, enabled=False)
    with pytest.raises(ModelProfileDisabledError):
        select_profile([personal], requested_id=personal.id, tenant_default_id=None)


def test_requested_non_vision_profile_is_rejected_when_vision_required() -> None:
    personal = _candidate(ModelProfileScope.PERSONAL, is_multimodal=False)
    with pytest.raises(ModelNotConfiguredError):
        select_profile([personal], requested_id=personal.id, tenant_default_id=None, requires_vision=True)


def test_tenant_default_used_when_nothing_requested() -> None:
    platform = _candidate(ModelProfileScope.PLATFORM)
    tenant = _candidate(ModelProfileScope.TENANT)
    chosen = select_profile([platform, tenant], requested_id=None, tenant_default_id=tenant.id)
    assert chosen is tenant


def test_tenant_default_pointing_at_personal_profile_is_ignored() -> None:
    platform = _candidate(ModelProfileScope.PLATFORM)
    personal = _candidate(ModelProfileScope.PERSONAL)
    chosen = select_profile([platform, personal], requested_id=None, tenant_default_id=personal.id)
    assert chosen is platform


def test_disabled_tenant_default_falls_through_to_platform() -> None:
    platform = _candidate(ModelProfileScope.PLATFORM)
    tenant = _candidate(ModelProfileScope.TENANT, enabled=False)
    chosen = select_profile([tenant, platform], requested_id=None, tenant_default_id=tenant.id)
    assert chosen is platform


def test_nothing_eligible_raises() -> None:
    personal = _candidate(ModelProfileScope.PERSONAL)
    with pytest.raises(ModelNotConfiguredError):
        select_profile([personal], requested_id=None, tenant_default_id=personal.id)


# ── 13 阶段真实栈验收：老师只配了个人模型时，批改（worker 发起、没有显式指定）要能用上布置老师自己的 ──


def _personal(owner: UUID, *, enabled: bool = True, is_multimodal: bool = True) -> ProfileCandidate:
    return ProfileCandidate(
        id=uuid4(),
        scope=ModelProfileScope.PERSONAL,
        enabled=enabled,
        is_multimodal=is_multimodal,
        owner_id=owner,
    )


def test_personal_fallback_uses_the_given_owners_profile() -> None:
    teacher = uuid4()
    mine = _personal(teacher)
    chosen = select_profile(
        [mine], requested_id=None, tenant_default_id=None, personal_fallback_owner_id=teacher
    )
    assert chosen is mine


def test_personal_fallback_never_uses_another_teachers_profile() -> None:
    teacher, other = uuid4(), uuid4()
    with pytest.raises(ModelNotConfiguredError):
        select_profile(
            [_personal(other)], requested_id=None, tenant_default_id=None, personal_fallback_owner_id=teacher
        )


def test_personal_profiles_are_ignored_without_a_fallback_owner() -> None:
    with pytest.raises(ModelNotConfiguredError):
        select_profile([_personal(uuid4())], requested_id=None, tenant_default_id=None)


def test_personal_fallback_respects_vision_requirement() -> None:
    teacher = uuid4()
    text_only = _personal(teacher, is_multimodal=False)
    vision = _personal(teacher, is_multimodal=True)
    chosen = select_profile(
        [text_only, vision],
        requested_id=None,
        tenant_default_id=None,
        requires_vision=True,
        personal_fallback_owner_id=teacher,
    )
    assert chosen is vision


def test_school_default_still_wins_over_personal_fallback() -> None:
    teacher = uuid4()
    school = _candidate(ModelProfileScope.TENANT)
    chosen = select_profile(
        [_personal(teacher), school],
        requested_id=None,
        tenant_default_id=school.id,
        personal_fallback_owner_id=teacher,
    )
    assert chosen is school


def test_personal_fallback_comes_before_platform_pool() -> None:
    teacher = uuid4()
    mine = _personal(teacher)
    platform = _candidate(ModelProfileScope.PLATFORM)
    chosen = select_profile(
        [platform, mine], requested_id=None, tenant_default_id=None, personal_fallback_owner_id=teacher
    )
    assert chosen is mine


def test_default_platform_profile_is_preferred_over_first_enabled() -> None:
    first = _candidate(ModelProfileScope.PLATFORM)
    default = ProfileCandidate(
        id=uuid4(), scope=ModelProfileScope.PLATFORM, enabled=True, is_multimodal=True, is_default=True
    )
    chosen = select_profile([first, default], requested_id=None, tenant_default_id=None)
    assert chosen is default


def test_disabled_platform_default_falls_back_to_first_enabled_platform() -> None:
    first = _candidate(ModelProfileScope.PLATFORM)
    default = ProfileCandidate(
        id=uuid4(), scope=ModelProfileScope.PLATFORM, enabled=False, is_multimodal=True, is_default=True
    )
    chosen = select_profile([default, first], requested_id=None, tenant_default_id=None)
    assert chosen is first
