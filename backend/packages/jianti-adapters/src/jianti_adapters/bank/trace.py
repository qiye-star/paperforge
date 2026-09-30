"""题目溯源链取数（阶段 14 R3）：源题 → 原卷 / 节 / 页码 → 入库 → 共享（审计）→ 采纳（审计）→ 被引用。

三种视角共用一份实现：运营看待采纳池里的校本题 / 公共题（可见学校名、跨租户引用），
学校管理员看本校校本题（引用只算本校，不含任何别校信息）。
共享 / 采纳时间来自审计（``question.share`` / ``public_question.adopt``），
没有审计（功能上线前的历史数据）时回退到题目 ``updated_at`` / ``created_at``。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from sqlalchemy import ColumnElement, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import QuestionStatus, RegionPart
from jianti_adapters.db.models.bank import Question, QuestionRegion
from jianti_adapters.db.models.identity import AuditLog, Tenant, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper, PaperItem
from jianti_adapters.db.models.teaching import Assignment, AssignmentItem
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.audit import AuditAction
from jianti_domains.bank.trace import (
    REFERENCE_CAP,
    AdoptFacts,
    SourceFacts,
    TraceStepData,
    build_steps,
)


@dataclass(frozen=True, slots=True)
class PaperRef:
    paper_id: UUID
    title: str
    tenant_name: str | None
    creator_name: str | None
    updated_at: datetime


@dataclass(frozen=True, slots=True)
class AssignmentRef:
    assignment_id: UUID
    title: str
    tenant_name: str | None
    created_at: datetime


@dataclass(frozen=True, slots=True)
class TraceResult:
    steps: list[TraceStepData]
    papers: list[PaperRef] = field(default_factory=list)
    assignments: list[AssignmentRef] = field(default_factory=list)
    total_papers: int = 0
    total_assignments: int = 0


async def _latest_audit(
    session: AsyncSession, *, action: AuditAction, tenant_id: UUID, target_id: UUID
) -> tuple[datetime, str | None] | None:
    row = (
        await session.execute(
            select(AuditLog.created_at, User.display_name)
            .outerjoin(User, User.id == AuditLog.actor_user_id)
            .where(
                AuditLog.action == action.value,
                AuditLog.tenant_id == tenant_id,
                AuditLog.target_id == str(target_id),
            )
            .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
            .limit(1)
        )
    ).first()
    return None if row is None else (row[0], row[1])


async def _source_facts(
    session: AsyncSession, question: Question, *, with_school: bool
) -> SourceFacts | None:
    row = (
        await session.execute(
            select(Document, DocumentSection.label, User.display_name)
            .select_from(Question)
            .join(Document, Document.id == Question.document_id)
            .outerjoin(DocumentSection, DocumentSection.id == Question.section_id)
            .outerjoin(User, User.id == Document.created_by)
            .where(Question.id == question.id)
        )
    ).first()
    if row is None:
        return None
    document, section_label, uploader = row
    page = (
        await session.execute(
            select(func.min(QuestionRegion.page_number)).where(
                QuestionRegion.question_id == question.id, QuestionRegion.part == RegionPart.QUESTION
            )
        )
    ).scalar_one_or_none()
    school_name = None
    if with_school:
        school_name = (
            await session.execute(select(Tenant.name).where(Tenant.id == question.tenant_id))
        ).scalar_one_or_none()
    share = await _latest_audit(
        session, action=AuditAction.QUESTION_SHARE, tenant_id=question.tenant_id, target_id=question.id
    )
    return SourceFacts(
        school_name=school_name,
        document_id=document.id,
        document_name=document.name,
        uploader_name=uploader,
        uploaded_at=document.created_at,
        section_name=section_label,
        question_number=question.number,
        page_number=int(page) if page is not None else question.page_number,
        question_updated_at=question.updated_at,
        document_updated_at=document.updated_at,
        approved=question.status == QuestionStatus.APPROVED,
        shared_at=share[0] if share else question.updated_at,
        shared_by=share[1] if share else None,
    )


@dataclass(frozen=True, slots=True)
class _Refs:
    papers: list[PaperRef]
    assignments: list[AssignmentRef]
    total_papers: int
    total_assignments: int
    school_count: int
    first_at: datetime | None


async def _references(
    session: AsyncSession, question_ids: Sequence[UUID], *, tenant_id: UUID | None
) -> _Refs:
    """``tenant_id`` 给定 = 只看该租户（学校视角，不带租户名）；``None`` = 跨租户（运营）。"""
    ids = list(question_ids)
    paper_filter: list[ColumnElement[bool]] = [PaperItem.question_id.in_(ids)]
    assignment_filter: list[ColumnElement[bool]] = [AssignmentItem.question_id.in_(ids)]
    if tenant_id is not None:
        paper_filter.append(PaperItem.tenant_id == tenant_id)
        assignment_filter.append(AssignmentItem.tenant_id == tenant_id)
    with_tenant = tenant_id is None

    total_papers, first_paper = (
        await session.execute(
            select(func.count(func.distinct(PaperItem.paper_id)), func.min(Paper.created_at))
            .select_from(PaperItem)
            .join(Paper, Paper.id == PaperItem.paper_id)
            .where(*paper_filter)
        )
    ).one()
    total_assignments, first_assignment = (
        await session.execute(
            select(func.count(func.distinct(AssignmentItem.assignment_id)), func.min(Assignment.created_at))
            .select_from(AssignmentItem)
            .join(Assignment, Assignment.id == AssignmentItem.assignment_id)
            .where(*assignment_filter)
        )
    ).one()

    papers = [
        PaperRef(
            paper_id=pid,
            title=title,
            tenant_name=tname if with_tenant else None,
            creator_name=creator,
            updated_at=updated,
        )
        for pid, title, updated, tname, creator in (
            await session.execute(
                select(Paper.id, Paper.title, Paper.updated_at, Tenant.name, User.display_name)
                .join(PaperItem, PaperItem.paper_id == Paper.id)
                .join(Tenant, Tenant.id == Paper.tenant_id)
                .outerjoin(User, User.id == Paper.created_by)
                .where(*paper_filter)
                .group_by(Paper.id, Paper.title, Paper.updated_at, Tenant.name, User.display_name)
                .order_by(Paper.updated_at.desc(), Paper.id)
                .limit(REFERENCE_CAP)
            )
        ).all()
    ]
    assignments = [
        AssignmentRef(
            assignment_id=aid, title=title, tenant_name=tname if with_tenant else None, created_at=created
        )
        for aid, title, created, tname in (
            await session.execute(
                select(Assignment.id, Assignment.title, Assignment.created_at, Tenant.name)
                .join(AssignmentItem, AssignmentItem.assignment_id == Assignment.id)
                .join(Tenant, Tenant.id == Assignment.tenant_id)
                .where(*assignment_filter)
                .group_by(Assignment.id, Assignment.title, Assignment.created_at, Tenant.name)
                .order_by(Assignment.created_at.desc(), Assignment.id)
                .limit(REFERENCE_CAP)
            )
        ).all()
    ]
    school_count = 0
    if with_tenant:
        tenants = set(
            (await session.execute(select(PaperItem.tenant_id).where(*paper_filter).distinct())).scalars()
        ) | set(
            (
                await session.execute(select(AssignmentItem.tenant_id).where(*assignment_filter).distinct())
            ).scalars()
        )
        school_count = len(tenants)
    dates = [d for d in (first_paper, first_assignment) if d is not None]
    return _Refs(
        papers,
        assignments,
        int(total_papers),
        int(total_assignments),
        school_count,
        min(dates) if dates else None,
    )


async def _assemble(
    session: AsyncSession,
    *,
    source: Question | None,
    adopt: AdoptFacts | None,
    reference_ids: Sequence[UUID],
    reference_tenant: UUID | None,
    ops: bool,
) -> TraceResult:
    facts = await _source_facts(session, source, with_school=ops) if source is not None else None
    refs = await _references(session, reference_ids, tenant_id=reference_tenant)
    steps = build_steps(
        source=facts,
        adopt=adopt,
        paper_count=refs.total_papers,
        assignment_count=refs.total_assignments,
        school_count=refs.school_count if ops else None,
        referenced_at=refs.first_at,
        include_school=ops,
    )
    return TraceResult(steps, refs.papers, refs.assignments, refs.total_papers, refs.total_assignments)


async def _adopt_facts(
    session: AsyncSession, public_question: Question, *, source_deleted: bool
) -> AdoptFacts:
    found = await _latest_audit(
        session,
        action=AuditAction.PUBLIC_QUESTION_ADOPT,
        tenant_id=PLATFORM_TENANT_ID,
        target_id=public_question.id,
    )
    return AdoptFacts(
        at=found[0] if found else public_question.created_at,
        actor=found[1] if found else None,
        source_deleted=source_deleted,
    )


async def adopted_copy_of(session: AsyncSession, source_id: UUID) -> Question | None:
    return (
        await session.execute(
            select(Question).where(
                Question.tenant_id == PLATFORM_TENANT_ID, Question.adopted_from_id == source_id
            )
        )
    ).scalar_one_or_none()


async def trace_school_question_for_ops(session: AsyncSession, question: Question) -> TraceResult:
    """待采纳池里的校本题：链 + 它自己与已采纳副本的引用（跨租户）。"""
    copy = await adopted_copy_of(session, question.id)
    adopt = await _adopt_facts(session, copy, source_deleted=False) if copy is not None else None
    ids = [question.id] + ([copy.id] if copy is not None else [])
    return await _assemble(
        session, source=question, adopt=adopt, reference_ids=ids, reference_tenant=None, ops=True
    )


async def trace_public_question(session: AsyncSession, public_question: Question) -> TraceResult:
    """公共题：源题（可能已删）→ … → 采纳 → 被引用（跨租户，运营视角）。"""
    source = (
        await session.get(Question, public_question.adopted_from_id)
        if public_question.adopted_from_id is not None
        else None
    )
    adopt = await _adopt_facts(session, public_question, source_deleted=source is None)
    return await _assemble(
        session,
        source=source,
        adopt=adopt,
        reference_ids=[public_question.id],
        reference_tenant=None,
        ops=True,
    )


async def trace_own_school_question(
    session: AsyncSession, *, tenant_id: UUID, question: Question
) -> TraceResult:
    """校管视角：只有本校的链，引用只算本校、不带租户名。"""
    return await _assemble(
        session,
        source=question,
        adopt=None,
        reference_ids=[question.id],
        reference_tenant=tenant_id,
        ops=False,
    )
