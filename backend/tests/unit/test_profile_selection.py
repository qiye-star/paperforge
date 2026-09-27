"""``select_profile`` 的三级优先序（07 §3.1）与 10c 的补丁：租户默认指向个人配置时忽略。

存量数据里可能已经有指向个人配置的租户默认（10c 之前教师能随意设），解析时不能让它生效。
"""

from __future__ import annotations

from uuid import uuid4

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
