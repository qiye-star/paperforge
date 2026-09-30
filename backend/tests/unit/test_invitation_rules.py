"""邀请纯规则（阶段 14 A4）：令牌/哈希/过期/状态流转/初始密码。断网可跑。"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

import pytest

from jianti_core.errors import InvitationExpiredError, InvitationNotPendingError
from jianti_domains.identity.invitations import (
    DEFAULT_EXPIRY_DAYS,
    InvitationState,
    default_expires_at,
    effective_state,
    generate_initial_password,
    generate_token,
    hash_token,
    next_state_on_accept,
    next_state_on_revoke,
    normalize_email,
)

_T0 = datetime(2026, 9, 30, 8, 0, tzinfo=UTC)


def test_token_is_urlsafe_and_unique() -> None:
    a, b = generate_token(), generate_token()
    assert a != b
    assert re.fullmatch(r"[A-Za-z0-9_-]{43,}", a)


def test_hash_is_sha256_hex_and_stable() -> None:
    digest = hash_token("abc")
    assert digest == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    assert len(hash_token(generate_token())) == 64


def test_default_expiry_is_seven_days() -> None:
    assert DEFAULT_EXPIRY_DAYS == 7
    assert default_expires_at(_T0) == _T0 + timedelta(days=7)


def test_normalize_email_lowercases_and_strips() -> None:
    assert normalize_email("  Foo@Example.COM ") == "foo@example.com"


def test_accept_pending_ok() -> None:
    assert (
        next_state_on_accept(InvitationState.PENDING, _T0 + timedelta(hours=1), _T0)
        is InvitationState.ACCEPTED
    )


def test_accept_expired_raises_expired() -> None:
    with pytest.raises(InvitationExpiredError) as info:
        next_state_on_accept(InvitationState.PENDING, _T0, _T0)
    assert info.value.code == "invitation_expired"
    assert info.value.status == 409


@pytest.mark.parametrize(
    "state", [InvitationState.ACCEPTED, InvitationState.REVOKED, InvitationState.EXPIRED]
)
def test_non_pending_cannot_transition(state: InvitationState) -> None:
    future = _T0 + timedelta(days=1)
    with pytest.raises(InvitationNotPendingError):
        next_state_on_accept(state, future, _T0)
    with pytest.raises(InvitationNotPendingError):
        next_state_on_revoke(state, future, _T0)


def test_revoke_pending_ok() -> None:
    assert (
        next_state_on_revoke(InvitationState.PENDING, _T0 + timedelta(hours=1), _T0)
        is InvitationState.REVOKED
    )


def test_effective_state_marks_overdue_pending_as_expired() -> None:
    overdue = _T0 - timedelta(seconds=1)
    assert effective_state(InvitationState.PENDING, overdue, _T0) is InvitationState.EXPIRED
    assert (
        effective_state(InvitationState.PENDING, _T0 + timedelta(seconds=1), _T0) is InvitationState.PENDING
    )
    assert effective_state(InvitationState.ACCEPTED, overdue, _T0) is InvitationState.ACCEPTED


def test_initial_password_shape() -> None:
    seen = set()
    for _ in range(200):
        pw = generate_initial_password()
        seen.add(pw)
        assert len(pw) == 16
        assert not set(pw) & set("0O1lIo")
        assert re.search(r"[A-Z]", pw)
        assert re.search(r"[a-z]", pw)
        assert re.search(r"\d", pw)
        assert re.fullmatch(r"[A-Za-z0-9]+", pw)
    assert len(seen) == 200
