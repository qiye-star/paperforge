"""标签目录（``tag_catalog``）的运营 / 校管维护与词表加载——阶段 14 D2，docs/rebuild/14 §4.2。

目录行属于某个租户：平台租户（``PLATFORM_TENANT_ID``）的行是全平台公共标签（运营维护），学校租户的行是本校
扩充（校管维护）。两个路由（``/platform/tag-catalog``、``/school/tag-catalog``）共用这里的操作，只是传入的
``tenant_id`` 不同——校管路径永远只碰本租户行。

**用量**：``question_tags`` 只记标签名（``tags`` 是租户级的名字表，没有学科/学段），所以「被题目使用」
= 有题挂着同名标签。运营视角统计全平台，校管视角只统计本校（不泄露别校数据）。

**词表**：``load_catalog_vocabulary`` 给识题分类与变式生成用：在用的目录名（平台 ∪ 本租户）
追加到代码预置之后，
已停用且没有同名在用行的名字从词表剔除；题上已有的标签不受影响。
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import cast
from uuid import UUID, uuid4

from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.tags import normalize_tag_names
from jianti_adapters.db.models.bank import QuestionTag, Tag, TagCatalog
from jianti_core.errors import (
    NotFoundError,
    TagInUseError,
    TagNameTakenError,
    TagParentInvalidError,
    ValidationError,
)
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.taxonomy import EDUCATION_STAGES, SUBJECTS

#: ``update_entry`` 里区分「没传 parentId」与「传了 null（变成根）」。
UNSET: object = object()


def check_subject_stage(subject: str | None, stage: str | None) -> None:
    if subject is not None and subject not in SUBJECTS:
        raise ValidationError("学科不在可选范围内", subject=subject)
    if stage is not None and stage not in EDUCATION_STAGES:
        raise ValidationError("学段不在可选范围内", stage=stage)


@dataclass(frozen=True, slots=True)
class CatalogEntry:
    row: TagCatalog
    usage_count: int


def _usage_scope(acting_tenant_id: UUID) -> UUID | None:
    """运营（平台租户）视角统计全平台；校管视角只统计本校。"""
    return None if acting_tenant_id == PLATFORM_TENANT_ID else acting_tenant_id


async def _usage_counts(
    session: AsyncSession, *, names: Iterable[str], tag_tenant_id: UUID | None
) -> dict[str, int]:
    """名字 → 挂着这个名字的 ``question_tags`` 行数；``tag_tenant_id`` 为空 = 全平台。"""
    wanted = list(set(names))
    if not wanted:
        return {}
    stmt = (
        select(Tag.name, func.count())
        .select_from(QuestionTag)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(Tag.name.in_(wanted))
        .group_by(Tag.name)
    )
    if tag_tenant_id is not None:
        stmt = stmt.where(Tag.tenant_id == tag_tenant_id)
    return {name: count for name, count in (await session.execute(stmt)).all()}


async def list_entries(
    session: AsyncSession,
    *,
    acting_tenant_id: UUID,
    tenant_ids: Iterable[UUID],
    subject: str | None,
    stage: str | None,
) -> list[CatalogEntry]:
    check_subject_stage(subject, stage)
    stmt = select(TagCatalog).where(TagCatalog.tenant_id.in_(list(tenant_ids)))
    if subject is not None:
        stmt = stmt.where(TagCatalog.subject == subject)
    if stage is not None:
        stmt = stmt.where(TagCatalog.stage == stage)
    stmt = stmt.order_by(TagCatalog.subject, TagCatalog.stage, TagCatalog.sort_order, TagCatalog.name)
    rows = (await session.execute(stmt)).scalars().all()
    counts = await _usage_counts(
        session, names=(r.name for r in rows), tag_tenant_id=_usage_scope(acting_tenant_id)
    )
    return [CatalogEntry(row=r, usage_count=counts.get(r.name, 0)) for r in rows]


async def usage_of(session: AsyncSession, *, row: TagCatalog, acting_tenant_id: UUID) -> int:
    counts = await _usage_counts(session, names=[row.name], tag_tenant_id=_usage_scope(acting_tenant_id))
    return counts.get(row.name, 0)


async def get_row(session: AsyncSession, *, tenant_id: UUID, tag_id: UUID) -> TagCatalog:
    row = (
        await session.execute(
            select(TagCatalog).where(TagCatalog.id == tag_id, TagCatalog.tenant_id == tenant_id)
        )
    ).scalar_one_or_none()
    if row is None:
        raise NotFoundError()
    return row


async def _name_taken(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    reserved_tenant_id: UUID | None,
    subject: str,
    stage: str,
    name: str,
    exclude_id: UUID | None = None,
) -> bool:
    tenants = [tenant_id] + ([reserved_tenant_id] if reserved_tenant_id is not None else [])
    stmt = select(TagCatalog.id).where(
        TagCatalog.tenant_id.in_(tenants),
        TagCatalog.subject == subject,
        TagCatalog.stage == stage,
        TagCatalog.name == name,
    )
    if exclude_id is not None:
        stmt = stmt.where(TagCatalog.id != exclude_id)
    return (await session.execute(stmt.limit(1))).first() is not None


async def _check_parent(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    subject: str,
    stage: str,
    parent_id: UUID,
    self_id: UUID | None,
) -> None:
    """上级必须是本租户同学科学段的行（不存在/别的租户 → 404），且不能形成环。"""
    parent = await get_row(session, tenant_id=tenant_id, tag_id=parent_id)
    if parent.subject != subject or parent.stage != stage:
        raise TagParentInvalidError(reason="scope_mismatch")
    if self_id is None:
        return
    cursor: TagCatalog | None = parent
    seen: set[UUID] = set()
    while cursor is not None and cursor.id not in seen:
        if cursor.id == self_id:
            raise TagParentInvalidError(reason="cycle")
        seen.add(cursor.id)
        cursor = await session.get(TagCatalog, cursor.parent_id) if cursor.parent_id is not None else None


async def create_entry(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    reserved_tenant_id: UUID | None,
    subject: str,
    stage: str,
    name: str,
    parent_id: UUID | None,
    sort_order: int | None,
) -> TagCatalog:
    check_subject_stage(subject, stage)
    normalized = normalize_tag_names([name])[0]
    if await _name_taken(
        session,
        tenant_id=tenant_id,
        reserved_tenant_id=reserved_tenant_id,
        subject=subject,
        stage=stage,
        name=normalized,
    ):
        raise TagNameTakenError(name=normalized)
    if parent_id is not None:
        await _check_parent(
            session, tenant_id=tenant_id, subject=subject, stage=stage, parent_id=parent_id, self_id=None
        )
    if sort_order is None:
        sibling = TagCatalog.parent_id.is_(None) if parent_id is None else TagCatalog.parent_id == parent_id
        current = (
            await session.execute(
                select(func.max(TagCatalog.sort_order)).where(
                    TagCatalog.tenant_id == tenant_id,
                    TagCatalog.subject == subject,
                    TagCatalog.stage == stage,
                    sibling,
                )
            )
        ).scalar_one_or_none()
        sort_order = 0 if current is None else current + 1
    row = TagCatalog(
        id=uuid4(),
        tenant_id=tenant_id,
        subject=subject,
        stage=stage,
        name=normalized,
        parent_id=parent_id,
        sort_order=sort_order,
        created_at=now(),
    )
    session.add(row)
    await session.flush()
    return row


async def update_entry(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    reserved_tenant_id: UUID | None,
    tag_id: UUID,
    name: str | None = None,
    parent_id: object = UNSET,
    sort_order: int | None = None,
    retired: bool | None = None,
) -> tuple[TagCatalog, list[str]]:
    """返回 (行, 实际发生的操作名列表)，操作名进审计 detail。"""
    row = await get_row(session, tenant_id=tenant_id, tag_id=tag_id)
    ops: list[str] = []
    if name is not None:
        normalized = normalize_tag_names([name])[0]
        if normalized != row.name:
            if await usage_of(session, row=row, acting_tenant_id=tenant_id) > 0:
                raise TagInUseError(name=row.name)
            if await _name_taken(
                session,
                tenant_id=tenant_id,
                reserved_tenant_id=reserved_tenant_id,
                subject=row.subject,
                stage=row.stage,
                name=normalized,
                exclude_id=row.id,
            ):
                raise TagNameTakenError(name=normalized)
            row.name = normalized
            ops.append("rename")
    if parent_id is not UNSET and parent_id != row.parent_id:
        new_parent = cast("UUID | None", parent_id)
        if new_parent is not None:
            await _check_parent(
                session,
                tenant_id=tenant_id,
                subject=row.subject,
                stage=row.stage,
                parent_id=new_parent,
                self_id=row.id,
            )
        row.parent_id = new_parent
        ops.append("reparent")
    if sort_order is not None and sort_order != row.sort_order:
        row.sort_order = sort_order
        ops.append("reorder")
    if retired is not None and retired != (row.retired_at is not None):
        row.retired_at = now() if retired else None
        ops.append("retire" if retired else "unretire")
    await session.flush()
    return row, ops


async def delete_entry(session: AsyncSession, *, tenant_id: UUID, tag_id: UUID) -> TagCatalog:
    row = await get_row(session, tenant_id=tenant_id, tag_id=tag_id)
    if await usage_of(session, row=row, acting_tenant_id=tenant_id) > 0:
        raise TagInUseError(name=row.name)
    # 下级变根（外键 SET NULL 在测试用的 SQLite 上不强制，这里显式做）。
    await session.execute(update(TagCatalog).where(TagCatalog.parent_id == row.id).values(parent_id=None))
    await session.execute(delete(TagCatalog).where(TagCatalog.id == row.id))
    await session.flush()
    return row


# ── 词表 ───────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class CatalogVocabulary:
    #: 在用的目录名（平台 ∪ 本租户），码点序。
    active: tuple[str, ...]
    #: 已停用且没有同名在用行的名字，码点序。
    retired: tuple[str, ...]


async def load_catalog_vocabulary(
    session: AsyncSession, *, tenant_id: UUID, stage: str, subject: str | None = None
) -> Mapping[str, CatalogVocabulary]:
    """学科 → 目录词表。平台租户的行对所有租户可见；别的学校的行永远不进来。"""
    stmt = select(TagCatalog.subject, TagCatalog.name, TagCatalog.retired_at).where(
        TagCatalog.tenant_id.in_([tenant_id, PLATFORM_TENANT_ID]), TagCatalog.stage == stage
    )
    if subject is not None:
        stmt = stmt.where(TagCatalog.subject == subject)
    active: dict[str, set[str]] = {}
    retired: dict[str, set[str]] = {}
    for row_subject, name, retired_at in (await session.execute(stmt)).all():
        (retired if retired_at is not None else active).setdefault(row_subject, set()).add(name)
    result: dict[str, CatalogVocabulary] = {}
    for key in active.keys() | retired.keys():
        live = active.get(key, set())
        result[key] = CatalogVocabulary(
            active=tuple(sorted(live)), retired=tuple(sorted(retired.get(key, set()) - live))
        )
    return result
