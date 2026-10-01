"""运营侧租户仓储（阶段 14 B1）：列表（带用量与规模统计）、读取、创建、状态流转。

所有读写都**排除 ``kind='platform'``**——平台租户只是公共数据的挂靠点，运营不该也不能在租户管理里
看到或停用它（对它的任何操作等同于 404）。

调用方（路由）负责事务边界与审计；这里只 ``flush``。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID

from sqlalchemy import ColumnElement, Select, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import (
    MembershipStatus,
    QuestionStatus,
    TeacherMode,
    TenantKind,
    TenantStatus,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.billing import TenantSettings, UsageRecord
from jianti_adapters.db.models.identity import Tenant, TenantMember
from jianti_adapters.db.models.papers import Paper
from jianti_core.errors import (
    NotFoundError,
    TenantDeletedError,
    TenantNotDeletedError,
    TenantRestoreWindowPassedError,
)
from jianti_core.time import now
from jianti_domains.billing.periods import period_bounds
from jianti_domains.billing.quota import QuotaPeriod
from jianti_domains.model_calls import ModelProfileScope

#: 软删除后可恢复的天数；超过后由 ``jianti-admin purge-tenants`` 真删（R1）。
RESTORE_WINDOW = timedelta(days=90)

_SORT_COLUMNS: dict[str, Any] = {
    "name": Tenant.name,
    "createdAt": Tenant.created_at,
    "kind": Tenant.kind,
    "status": Tenant.status,
    "id": Tenant.id,
}
SORT_FIELDS = frozenset(_SORT_COLUMNS) - {"id"}


@dataclass(frozen=True, slots=True)
class TenantRow:
    id: UUID
    name: str
    kind: str
    status: str
    created_at: datetime
    deleted_at: datetime | None
    user_count: int
    question_count: int
    paper_count: int
    month_usage_cost_cny: Decimal | None


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _stats_query(month_start: datetime, month_end: datetime) -> Select[Any]:
    user_count = (
        select(func.count())
        .select_from(TenantMember)
        .where(TenantMember.tenant_id == Tenant.id, TenantMember.status == MembershipStatus.ACTIVE)
        .correlate(Tenant)
        .scalar_subquery()
    )
    question_count = (
        select(func.count())
        .select_from(Question)
        .where(Question.tenant_id == Tenant.id, Question.status == QuestionStatus.APPROVED)
        .correlate(Tenant)
        .scalar_subquery()
    )
    paper_count = (
        select(func.count())
        .select_from(Paper)
        .where(Paper.tenant_id == Tenant.id)
        .correlate(Tenant)
        .scalar_subquery()
    )
    # SUM 在没有行、或全部是 NULL（未定价）时得到 NULL——正是「无已定价用量」的语义。
    month_cost = (
        select(func.sum(UsageRecord.cost_cny))
        .where(
            UsageRecord.tenant_id == Tenant.id,
            UsageRecord.scope == ModelProfileScope.PLATFORM,
            UsageRecord.created_at >= month_start,
            UsageRecord.created_at < month_end,
        )
        .correlate(Tenant)
        .scalar_subquery()
    )
    return select(
        Tenant,
        user_count.label("user_count"),
        question_count.label("question_count"),
        paper_count.label("paper_count"),
        month_cost.label("month_cost"),
    ).where(Tenant.kind != TenantKind.PLATFORM)


def _to_row(row: Any) -> TenantRow:
    tenant: Tenant = row[0]
    cost = row.month_cost
    return TenantRow(
        id=tenant.id,
        name=tenant.name,
        kind=tenant.kind.value,
        status=tenant.status.value,
        created_at=tenant.created_at,
        deleted_at=tenant.deleted_at,
        user_count=int(row.user_count or 0),
        question_count=int(row.question_count or 0),
        paper_count=int(row.paper_count or 0),
        month_usage_cost_cny=None if cost is None else Decimal(str(cost)),
    )


async def list_tenants(
    session: AsyncSession,
    *,
    q: str | None,
    status: TenantStatus | None,
    kind: TenantKind | None,
    include_deleted: bool,
    order_by: Sequence[tuple[str, bool]],
    offset: int,
    limit: int,
) -> tuple[list[TenantRow], int]:
    """``order_by`` 是 ``(字段名, 是否降序)`` 序列，字段名须在 ``SORT_FIELDS ∪ {id}`` 内（调用方已校验）。"""
    start, end = period_bounds(QuotaPeriod.MONTH, now())
    conditions: list[ColumnElement[bool]] = []
    if not include_deleted:
        conditions.append(Tenant.deleted_at.is_(None))
    if status is not None:
        conditions.append(Tenant.status == status)
    if kind is not None:
        conditions.append(Tenant.kind == kind)
    if q:
        conditions.append(func.lower(Tenant.name).like(f"%{_escape_like(q.lower())}%", escape="\\"))

    total = (
        await session.execute(
            select(func.count()).select_from(Tenant).where(Tenant.kind != TenantKind.PLATFORM, *conditions)
        )
    ).scalar_one()

    stmt = _stats_query(start, end).where(*conditions)
    for field, descending in order_by:
        column = _SORT_COLUMNS[field]
        stmt = stmt.order_by(column.desc() if descending else column.asc())
    stmt = stmt.offset(offset).limit(limit)
    rows = (await session.execute(stmt)).all()
    return [_to_row(r) for r in rows], int(total)


async def get_tenant_row(session: AsyncSession, tenant_id: UUID) -> TenantRow:
    start, end = period_bounds(QuotaPeriod.MONTH, now())
    row = (await session.execute(_stats_query(start, end).where(Tenant.id == tenant_id))).first()
    if row is None:
        raise NotFoundError()
    return _to_row(row)


async def get_managed_tenant(session: AsyncSession, tenant_id: UUID) -> Tenant:
    """取出可管理的租户（行级 ``FOR UPDATE``，SQLite 下自动忽略）；不存在或是平台租户 → 404。"""
    tenant = (
        await session.execute(
            select(Tenant).where(Tenant.id == tenant_id, Tenant.kind != TenantKind.PLATFORM).with_for_update()
        )
    ).scalar_one_or_none()
    if tenant is None:
        raise NotFoundError()
    return tenant


async def create_tenant(session: AsyncSession, *, kind: TenantKind, name: str, casdoor_org: str) -> Tenant:
    tenant = Tenant(name=name, kind=kind, status=TenantStatus.ACTIVE, casdoor_org=casdoor_org)
    session.add(tenant)
    await session.flush()
    session.add(
        TenantSettings(
            tenant_id=tenant.id,
            teacher_mode=TeacherMode.SCHOOL if kind is TenantKind.SCHOOL else TeacherMode.PERSONAL,
        )
    )
    await session.flush()
    return tenant


def rename(tenant: Tenant, name: str) -> None:
    tenant.name = name


async def set_kind(session: AsyncSession, tenant: Tenant, kind: TenantKind) -> bool:
    """切换学校 / 个人模式：``tenants.kind`` 与 ``tenant_settings.teacher_mode`` 一起改（创建时成对设置）。

    教师端的导航（班级、作业批改）按 ``teacher_mode`` 显示，``kind`` 则是运营看到的租户类型——
    两者必须一致，否则会出现「运营看是学校、教师看是个人」的分叉。不动任何业务数据：
    已有的班级、作业、成员都原样保留，只是入口隐藏 / 显示。返回是否真的变了。
    平台租户不可管理（调用方 ``get_managed_tenant`` 已挡掉），这里也不接受把租户改成 platform。
    """
    if kind is TenantKind.PLATFORM:
        raise NotFoundError()
    mode = TeacherMode.SCHOOL if kind is TenantKind.SCHOOL else TeacherMode.PERSONAL
    settings_row = await session.get(TenantSettings, tenant.id)
    changed = tenant.kind is not kind
    tenant.kind = kind
    if settings_row is None:
        session.add(TenantSettings(tenant_id=tenant.id, teacher_mode=mode))
    else:
        changed = changed or settings_row.teacher_mode is not mode
        settings_row.teacher_mode = mode
    await session.flush()
    return changed


def set_status(tenant: Tenant, status: TenantStatus) -> bool:
    """停用/启用。已软删除 → 409 ``tenant_deleted``（要先恢复）。返回状态是否真的变了。"""
    if tenant.deleted_at is not None:
        raise TenantDeletedError()
    if tenant.status is status:
        return False
    tenant.status = status
    return True


def soft_delete(tenant: Tenant) -> None:
    if tenant.deleted_at is not None:
        raise TenantDeletedError()
    tenant.deleted_at = now()
    tenant.status = TenantStatus.DISABLED


def restore(tenant: Tenant) -> None:
    if tenant.deleted_at is None:
        raise TenantNotDeletedError()
    deleted_at = tenant.deleted_at
    if deleted_at.tzinfo is None:  # SQLite 测试库读回无时区时间；生产（timestamptz）恒带时区
        deleted_at = deleted_at.replace(tzinfo=UTC)
    if now() - deleted_at > RESTORE_WINDOW:
        raise TenantRestoreWindowPassedError()
    tenant.deleted_at = None
    tenant.status = TenantStatus.ACTIVE
