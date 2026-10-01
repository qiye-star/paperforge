"""阶段 14 R7：审计动作、事件与脱敏（零 IO）。

只记关键操作；``audit_logs.action`` 取本文件 ``AuditAction`` 的取值，按 ``<对象>.<动作>`` 命名。
顶层兄弟模块，六领域皆可合法 import。
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from enum import Enum, StrEnum
from typing import Any, Literal, Protocol
from uuid import UUID


class AuditAction(StrEnum):
    TENANT_CREATE = "tenant.create"
    TENANT_DISABLE = "tenant.disable"
    TENANT_ENABLE = "tenant.enable"
    TENANT_SOFT_DELETE = "tenant.soft_delete"
    TENANT_RESTORE = "tenant.restore"
    QUOTA_UPSERT = "quota.upsert"
    QUOTA_DELETE = "quota.delete"
    MODEL_PROFILE_CREATE = "model_profile.create"
    MODEL_PROFILE_UPDATE = "model_profile.update"
    MODEL_PROFILE_DELETE = "model_profile.delete"
    MODEL_PROFILE_SET_DEFAULT = "model_profile.set_default"
    MODEL_PROFILE_REPRICE = "model_profile.reprice"
    PUBLIC_QUESTION_ADOPT = "public_question.adopt"
    PUBLIC_QUESTION_TAKEDOWN = "public_question.takedown"
    PRESET_PUBLISH = "preset.publish"
    PRESET_RETIRE = "preset.retire"
    MEMBER_INVITE = "member.invite"
    MEMBER_REVOKE_INVITE = "member.revoke_invite"
    MEMBER_DISABLE = "member.disable"
    MEMBER_ENABLE = "member.enable"
    ROSTER_IMPORT = "roster.import"
    SCHOOL_QUESTION_TAKEDOWN = "school_question.takedown"
    TENANT_ADMIN_INVITE = "tenant_admin.invite"
    USER_DISABLE = "user.disable"
    USER_ENABLE = "user.enable"
    TAG_CATALOG_CHANGE = "tag_catalog.change"
    TENANT_UPDATE = "tenant.update"
    PUBLIC_QUESTION_REPUBLISH = "public_question.republish"
    PUBLIC_QUESTION_UPDATE = "public_question.update"
    QUESTION_SHARE = "question.share"
    QUESTION_UNSHARE = "question.unshare"
    USER_RESET_PASSWORD = "user.reset_password"  # noqa: S105
    USER_CHANGE_PASSWORD = "user.change_password"  # noqa: S105
    USER_UPDATE_PROFILE = "user.update_profile"
    STUDENT_ACCOUNT_CREATE = "student.account_create"


AuditActorPool = Literal["biz", "ops"]


@dataclass(frozen=True, slots=True)
class AuditEvent:
    tenant_id: UUID
    actor_user_id: UUID | None
    actor_pool: AuditActorPool
    action: str
    target_type: str
    target_id: str | None
    detail: Mapping[str, Any] = field(default_factory=dict)
    id: UUID | None = None
    created_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class AuditPage:
    items: Sequence[AuditEvent]
    total: int


class AuditPort(Protocol):
    """适配器实现；session/事务由调用方持有（``session`` 的具体类型由实现决定）。"""

    async def record(
        self,
        session: Any,
        *,
        tenant_id: UUID,
        actor_user_id: UUID | None,
        actor_pool: AuditActorPool,
        action: AuditAction | str,
        target_type: str,
        target_id: str | None,
        detail: Mapping[str, Any] | None,
    ) -> AuditEvent: ...

    async def list_logs(
        self,
        session: Any,
        *,
        tenant_id: UUID | None,
        action: AuditAction | str | None,
        limit: int,
        offset: int,
        since: datetime | None,
    ) -> AuditPage: ...


_SENSITIVE_SUBSTRINGS = ("apikey", "password", "passwd", "secret", "credential", "authorization")
_NON_ALNUM = re.compile(r"[^a-z0-9]")
#: 嵌套过深的部分直接丢弃（置 None），防止病态输入。
MAX_DEPTH = 8


def _is_sensitive_key(key: str) -> bool:
    normalized = _NON_ALNUM.sub("", key.lower())
    if any(part in normalized for part in _SENSITIVE_SUBSTRINGS):
        return True
    # token / accessToken / refresh_token 要剥；inputTokens / tokenCount 是用量数字，保留。
    return normalized.endswith("token")


def _scrub_value(value: Any, depth: int) -> Any:
    if depth > MAX_DEPTH:
        return None
    if isinstance(value, Mapping):
        return {str(k): _scrub_value(v, depth + 1) for k, v in value.items() if not _is_sensitive_key(str(k))}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_scrub_value(v, depth + 1) for v in value]
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, Enum):
        return _scrub_value(value.value, depth)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)  # UUID / Decimal 等：转字符串，保证结果一定 JSON 可序列化


def scrub_detail(detail: Mapping[str, Any] | None) -> dict[str, Any]:
    """递归删除疑似凭据的键（apiKey/password/secret/token 等，忽略大小写与分隔符），
    并把 UUID/Decimal/枚举/时间转成 JSON 友好的值。永不抛错。整个键删除而不留占位。"""
    if not detail:
        return {}
    scrubbed: dict[str, Any] = _scrub_value(detail, 0)
    return scrubbed
