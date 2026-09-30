"""题目溯源（阶段 14 R3，决策 53）的共用响应模型：``QuestionTraceOut`` = 有序步骤 + 引用清单。

运营端与校管端共用；学校视角下 ``tenantName`` / ``schoolName`` / ``schoolCount`` 恒为 ``null``。
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from jianti_adapters.bank.trace import TraceResult
from jianti_api.schemas import CamelModel

TraceKey = Literal["source_school", "uploaded", "reviewed", "shared", "adopted", "referenced"]


class TraceDetailOut(CamelModel):
    document_name: str | None = None
    document_id: UUID | None = None
    section_name: str | None = None
    question_number: str | None = None
    page_number: int | None = None
    #: 只有运营端有。
    school_name: str | None = None
    paper_count: int | None = None
    assignment_count: int | None = None
    #: 只有运营端有（跨租户的学校数）。
    school_count: int | None = None
    #: 采纳步骤：源题已被删除。
    source_deleted: bool | None = None


class TraceStepOut(CamelModel):
    key: TraceKey
    title: str
    at: datetime | None
    actor: str | None
    detail: TraceDetailOut


class TracePaperRefOut(CamelModel):
    paper_id: UUID
    title: str
    #: 只有运营端有。
    tenant_name: str | None
    creator_name: str | None
    updated_at: datetime


class TraceAssignmentRefOut(CamelModel):
    assignment_id: UUID
    title: str
    #: 只有运营端有。
    tenant_name: str | None
    created_at: datetime


class TraceReferencesOut(CamelModel):
    #: 各最多 50 条，另给总数。
    papers: list[TracePaperRefOut]
    assignments: list[TraceAssignmentRefOut]
    total_papers: int
    total_assignments: int


class QuestionTraceOut(CamelModel):
    steps: list[TraceStepOut]
    references: TraceReferencesOut


def trace_out(result: TraceResult) -> QuestionTraceOut:
    return QuestionTraceOut(
        steps=[
            TraceStepOut(
                key=step.key,
                title=step.title,
                at=step.at,
                actor=step.actor,
                detail=TraceDetailOut(
                    document_name=step.document_name,
                    document_id=step.document_id,
                    section_name=step.section_name,
                    question_number=step.question_number,
                    page_number=step.page_number,
                    school_name=step.school_name,
                    paper_count=step.paper_count,
                    assignment_count=step.assignment_count,
                    school_count=step.school_count,
                    source_deleted=step.source_deleted,
                ),
            )
            for step in result.steps
        ],
        references=TraceReferencesOut(
            papers=[
                TracePaperRefOut(
                    paper_id=p.paper_id,
                    title=p.title,
                    tenant_name=p.tenant_name,
                    creator_name=p.creator_name,
                    updated_at=p.updated_at,
                )
                for p in result.papers
            ],
            assignments=[
                TraceAssignmentRefOut(
                    assignment_id=a.assignment_id,
                    title=a.title,
                    tenant_name=a.tenant_name,
                    created_at=a.created_at,
                )
                for a in result.assignments
            ],
            total_papers=result.total_papers,
            total_assignments=result.total_assignments,
        ),
    )
