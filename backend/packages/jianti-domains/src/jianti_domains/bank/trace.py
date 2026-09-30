"""题目溯源链（阶段 14 R3，决策 53）：由事实拼出有序步骤，零 IO。

步骤键固定顺序：``source_school → uploaded → reviewed → shared → adopted → referenced``；
缺事实的步骤不出现（如学校视角没有 ``source_school`` / ``adopted``，没被引用没有 ``referenced``）。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Final, Literal
from uuid import UUID

TraceKey = Literal["source_school", "uploaded", "reviewed", "shared", "adopted", "referenced"]

TRACE_TITLES: Final[dict[str, str]] = {
    "source_school": "来源学校",
    "uploaded": "上传原卷",
    "reviewed": "审核入库",
    "shared": "共享到校本库",
    "adopted": "采纳进公共题库",
    "referenced": "被试卷引用",
}

#: 引用清单每类最多返回的条数（另给总数）。
REFERENCE_CAP: Final = 50


def source_label(document_name: str | None, number: str | None) -> str | None:
    """列表里的轻量来源：「文档名 · 第 N 题」。"""
    if not document_name or not number:
        return None
    return f"{document_name} · 第 {number} 题"


@dataclass(frozen=True, slots=True)
class SourceFacts:
    """源题（校本题）与其原卷的事实。"""

    school_name: str | None
    document_id: UUID
    document_name: str
    uploader_name: str | None
    uploaded_at: datetime
    section_name: str | None
    question_number: str
    page_number: int | None
    question_updated_at: datetime
    document_updated_at: datetime
    approved: bool
    shared_at: datetime | None
    shared_by: str | None


@dataclass(frozen=True, slots=True)
class AdoptFacts:
    at: datetime
    actor: str | None
    source_deleted: bool


@dataclass(frozen=True, slots=True)
class TraceStepData:
    key: TraceKey
    title: str
    at: datetime | None
    actor: str | None
    document_name: str | None = None
    document_id: UUID | None = None
    section_name: str | None = None
    question_number: str | None = None
    page_number: int | None = None
    school_name: str | None = None
    paper_count: int | None = None
    assignment_count: int | None = None
    school_count: int | None = None
    source_deleted: bool | None = None


def reviewed_at(facts: SourceFacts) -> datetime:
    """入库时间：没有专门的列，取题目 ``updated_at``；共享会把它顶到共享时刻，此时改取文档更新时间
    （不晚于共享时间），保证顺序不倒挂。"""
    if facts.shared_at is not None and facts.question_updated_at >= facts.shared_at:
        return min(facts.document_updated_at, facts.shared_at)
    return facts.question_updated_at


def build_steps(
    *,
    source: SourceFacts | None,
    adopt: AdoptFacts | None,
    paper_count: int,
    assignment_count: int,
    school_count: int | None,
    referenced_at: datetime | None,
    include_school: bool,
) -> list[TraceStepData]:
    steps: list[TraceStepData] = []
    if source is not None:
        if include_school and source.school_name:
            steps.append(
                TraceStepData(
                    "source_school", TRACE_TITLES["source_school"], None, None, school_name=source.school_name
                )
            )
        steps.append(
            TraceStepData(
                "uploaded",
                TRACE_TITLES["uploaded"],
                source.uploaded_at,
                source.uploader_name,
                document_name=source.document_name,
                document_id=source.document_id,
                section_name=source.section_name,
                question_number=source.question_number,
                page_number=source.page_number,
            )
        )
        if source.approved:
            steps.append(
                TraceStepData(
                    "reviewed",
                    TRACE_TITLES["reviewed"],
                    reviewed_at(source),
                    None,
                    document_name=source.document_name,
                    question_number=source.question_number,
                    page_number=source.page_number,
                )
            )
        if source.shared_at is not None:
            steps.append(TraceStepData("shared", TRACE_TITLES["shared"], source.shared_at, source.shared_by))
    if adopt is not None:
        steps.append(
            TraceStepData(
                "adopted", TRACE_TITLES["adopted"], adopt.at, adopt.actor, source_deleted=adopt.source_deleted
            )
        )
    if paper_count or assignment_count:
        steps.append(
            TraceStepData(
                "referenced",
                TRACE_TITLES["referenced"],
                referenced_at,
                None,
                paper_count=paper_count,
                assignment_count=assignment_count,
                school_count=school_count,
            )
        )
    return steps
