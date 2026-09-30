"""邀请的纯规则（阶段 14 A4，docs/plan/14 R3）。零 IO：令牌、哈希、过期、状态流转、初始密码。

数据库行与持久化在 ``jianti_adapters.identity.invitations``；这里只回答「这个转移合法吗」。
"""

from __future__ import annotations

import hashlib
import secrets
from datetime import UTC, datetime, timedelta
from enum import StrEnum

from jianti_core.errors import InvitationExpiredError, InvitationNotPendingError

#: 邀请默认有效期（天）。
DEFAULT_EXPIRY_DAYS = 7

#: 初始密码字母表：去掉易混字符 0 O o 1 l I。
_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ"
_LOWER = "abcdefghijkmnpqrstuvwxyz"
_DIGITS = "23456789"
_PASSWORD_ALPHABET = _UPPER + _LOWER + _DIGITS
INITIAL_PASSWORD_LENGTH = 16


class InvitationState(StrEnum):
    """与 ``jianti_adapters.db.enums.InvitationStatus`` 取值一致（域内不 import adapters）。"""

    PENDING = "pending"
    ACCEPTED = "accepted"
    REVOKED = "revoked"
    EXPIRED = "expired"


def generate_token() -> str:
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    """SHA-256 十六进制（64 字符）。库里只存它，明文只在创建时返回一次。"""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def default_expires_at(now: datetime, days: int = DEFAULT_EXPIRY_DAYS) -> datetime:
    return now + timedelta(days=days)


def _aware(value: datetime) -> datetime:
    """SQLite 读回的 datetime 是 naive（Postgres timestamptz 是 aware）；naive 一律按 UTC 解释。"""
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


def is_expired(expires_at: datetime, now: datetime) -> bool:
    return _aware(now) >= _aware(expires_at)


def normalize_email(email: str) -> str:
    return email.strip().lower()


def effective_state(state: InvitationState, expires_at: datetime, now: datetime) -> InvitationState:
    """pending 且已过期 → expired；其余原样。"""
    if state is InvitationState.PENDING and is_expired(expires_at, now):
        return InvitationState.EXPIRED
    return state


def next_state_on_accept(state: InvitationState, expires_at: datetime, now: datetime) -> InvitationState:
    """pending → accepted；非 pending 抛 InvitationNotPendingError，已过期抛 InvitationExpiredError。"""
    if state is not InvitationState.PENDING:
        raise InvitationNotPendingError(status=state.value)
    if is_expired(expires_at, now):
        raise InvitationExpiredError()
    return InvitationState.ACCEPTED


def next_state_on_revoke(state: InvitationState, expires_at: datetime, now: datetime) -> InvitationState:
    """pending → revoked。非 pending 抛 ``InvitationNotPendingError``。

    已过期抛 ``InvitationExpiredError``（调用方应把它落成 expired）。
    """
    if state is not InvitationState.PENDING:
        raise InvitationNotPendingError(status=state.value)
    if is_expired(expires_at, now):
        raise InvitationExpiredError()
    return InvitationState.REVOKED


def generate_initial_password() -> str:
    """16 位、无易混字符，且保证含大写、小写、数字各至少一个（满足常见密码策略）。"""
    chars = [secrets.choice(_UPPER), secrets.choice(_LOWER), secrets.choice(_DIGITS)]
    chars += [secrets.choice(_PASSWORD_ALPHABET) for _ in range(INITIAL_PASSWORD_LENGTH - len(chars))]
    secrets.SystemRandom().shuffle(chars)
    return "".join(chars)
