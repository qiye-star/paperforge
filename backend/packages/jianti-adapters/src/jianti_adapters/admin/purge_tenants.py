"""``jianti-admin purge-tenants``：软删除满 90 天的租户真删（阶段 14 B1，docs/plan/14 R1）。

``build_purge_plan()`` 只读：列出 ``deleted_at`` 早于「当前时间 - 90 天」的租户及其在每张表里的行数；
``apply_purge_plan()`` 写库：**同一个事务**里按外键依赖的逆序（``Base.metadata.sorted_tables`` 的反向）逐表
``DELETE ... WHERE tenant_id = :id``，最后删 ``tenants`` 行。除 ``tenants``/``users`` 外所有表都带
``tenant_id``（``test_tenant_coverage`` 强制），所以不需要维护一份手写的表清单——新增业务表自动纳入。

- 表内自引用外键（文件夹树、``questions.parent_question_id`` 等）先置 NULL，避免同一语句里
  「父先于子被删」触发 RESTRICT。
- 其他租户的行仍引用本租户的行（RESTRICT 且非本租户可清）时，整个应用回滚并抛 ``PurgeBlockedError``，
  列出每个被阻塞的租户与表——不做部分删除。
- ``users`` 不删（用户镜像可以同时属于多个租户，也可能是运营账号）；MinIO 里的对象不在这里删，
  下一次 ``jianti-admin gc-objects`` 会把它们当孤儿回收。
- 时间由调用方传入（``at``），单测用假时钟；默认取 ``jianti_core.time.now()``。
- 审计：被删租户自己的审计行随租户一起删；另在平台租户下记一条 ``tenant.purge``（只含租户名与各表行数）。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import Table, delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.audit.repository import SqlAuditRepository
from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import TenantKind
from jianti_adapters.db.models.identity import Tenant
from jianti_adapters.platform.tenants_repository import RESTORE_WINDOW
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID

#: 审计动作用字符串（``AuditAction`` 枚举是 R7 文档范围的固定清单，清理是运维动作）。
PURGE_AUDIT_ACTION = "tenant.purge"


@dataclass(frozen=True, slots=True)
class TenantPurgePlan:
    tenant_id: UUID
    name: str
    deleted_at: datetime
    #: 表名 → 行数（只含非零；``tenants`` 自己那一行不计入）。
    row_counts: dict[str, int]

    @property
    def total_rows(self) -> int:
        return sum(self.row_counts.values())


@dataclass(frozen=True, slots=True)
class PurgePlan:
    cutoff: datetime
    tenants: list[TenantPurgePlan] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class PurgeBlocker:
    tenant_id: UUID
    table: str
    reason: str


class PurgeBlockedError(RuntimeError):
    """仍有 RESTRICT 引用挡住删除；已整体回滚，什么都没删。"""

    def __init__(self, blockers: list[PurgeBlocker]) -> None:
        self.blockers = blockers
        detail = "; ".join(f"{b.tenant_id}@{b.table}: {b.reason}" for b in blockers)
        super().__init__(f"清理被外键约束阻塞，已回滚：{detail}")


def _tenant_tables() -> list[Table]:
    """带 ``tenant_id`` 的表，按外键依赖**逆序**（子表在前）。``tenants`` 本身不在内。"""
    return [t for t in reversed(Base.metadata.sorted_tables) if "tenant_id" in t.c and t.name != "tenants"]


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


async def build_purge_plan(session: AsyncSession, *, at: datetime | None = None) -> PurgePlan:
    moment = at if at is not None else now()
    cutoff = moment - RESTORE_WINDOW
    rows = (
        await session.execute(
            select(Tenant)
            .where(Tenant.deleted_at.is_not(None), Tenant.kind != TenantKind.PLATFORM)
            .order_by(Tenant.deleted_at, Tenant.id)
        )
    ).scalars()
    plans: list[TenantPurgePlan] = []
    for tenant in rows:
        if tenant.deleted_at is None or _aware(tenant.deleted_at) >= cutoff:
            continue
        counts: dict[str, int] = {}
        for table in _tenant_tables():
            count = (
                await session.execute(
                    select(func.count()).select_from(table).where(table.c.tenant_id == tenant.id)
                )
            ).scalar_one()
            if count:
                counts[table.name] = int(count)
        plans.append(
            TenantPurgePlan(
                tenant_id=tenant.id, name=tenant.name, deleted_at=tenant.deleted_at, row_counts=counts
            )
        )
    return PurgePlan(cutoff=cutoff, tenants=plans)


async def _purge_one(session: AsyncSession, plan: TenantPurgePlan) -> PurgeBlocker | None:
    tenant_id = plan.tenant_id
    current: str = "tenants"
    savepoint = await session.begin_nested()
    try:
        for table in _tenant_tables():
            current = table.name
            for fk in table.foreign_keys:
                if fk.column.table is table:  # 自引用：先摘掉，免得同语句里父先于子被删
                    await session.execute(
                        update(table).where(table.c.tenant_id == tenant_id).values({fk.parent.name: None})
                    )
            await session.execute(delete(table).where(table.c.tenant_id == tenant_id))
        current = "tenants"
        await session.execute(delete(Tenant).where(Tenant.id == tenant_id))
    except IntegrityError as exc:
        await savepoint.rollback()
        orig = exc.orig
        pg_error = getattr(orig, "__cause__", None) or orig
        constraint = getattr(pg_error, "constraint_name", None) or str(orig)[:200]
        return PurgeBlocker(tenant_id=tenant_id, table=current, reason=str(constraint))
    await savepoint.commit()
    return None


async def apply_purge_plan(session: AsyncSession, plan: PurgePlan) -> list[UUID]:
    """逐租户在 SAVEPOINT 里删；任何一个租户被阻塞则整体回滚并抛 ``PurgeBlockedError``（带全部阻塞项）。"""
    outer = await session.begin_nested()
    blockers: list[PurgeBlocker] = []
    purged: list[UUID] = []
    audit_repo = SqlAuditRepository()
    for tenant_plan in plan.tenants:
        blocker = await _purge_one(session, tenant_plan)
        if blocker is not None:
            blockers.append(blocker)
            continue
        purged.append(tenant_plan.tenant_id)
        await audit_repo.record(
            session,
            tenant_id=PLATFORM_TENANT_ID,
            actor_user_id=None,
            actor_pool="ops",
            action=PURGE_AUDIT_ACTION,
            target_type="tenant",
            target_id=str(tenant_plan.tenant_id),
            detail={"name": tenant_plan.name, "rowCounts": tenant_plan.row_counts},
        )
    if blockers:
        await outer.rollback()
        raise PurgeBlockedError(blockers)
    await outer.commit()
    return purged
