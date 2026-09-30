"""``/school/assignments`` 与 ``/school/reports/*``：学校管理员的全校作业与学情报表（阶段 14 Wave C · C4，
规格 docs/rebuild/14 §3.4）。

- 只有学校管理员（``Action.SCHOOL_REPORT_VIEW``）；教师 / 学生 / 运营 → 404（``require`` 的统一口径）。
- 全部按 ``ctx.tenant_id`` 取数，别校数据永远不出现；``classId`` 不属于本校 → 404。
- 报表只统计已评（``reviewed``/``published``）提交；``since``/``until`` 按作业创建时间（含端点）。
  不带时区的时间当 UTC。算术在 ``jianti_domains.teaching.school_reports``。
- 没有数据是 ``null`` 而不是 0 / 报错。
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.teaching import school_report_repository as repo
from jianti_api.deps import get_session, require
from jianti_api.pagination import Page as PageResult
from jianti_api.pagination import Pagination
from jianti_api.school_report_schemas import (
    ClassReportOut,
    SchoolAssignmentListParams,
    SchoolAssignmentOut,
    SchoolClassesOut,
    SchoolMasteryOut,
    SchoolOverviewOut,
    SchoolTeachersOut,
    assignment_row_out,
    bucket_out,
    mastery_out,
    teacher_out,
    to_float,
    weak_tag_out,
)
from jianti_core.errors import NotFoundError
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.teaching import school_reports as calc
from jianti_domains.teaching.analytics import WEAK_RATE_THRESHOLD

router = APIRouter(prefix="/school", tags=["school"])

ReportCtx = Annotated[TenantContext, Depends(require(Action.SCHOOL_REPORT_VIEW))]
Session = Annotated[AsyncSession, Depends(get_session)]
Since = Annotated[datetime | None, Query(description="作业创建时间下界（含）")]
Until = Annotated[datetime | None, Query(description="作业创建时间上界（含）")]


def _aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value


def _sums(totals: Iterable[calc.GradedTotal]) -> tuple[Decimal, Decimal]:
    earned = Decimal(0)
    maximum = Decimal(0)
    for total in totals:
        earned += total.earned
        maximum += total.maximum
    return earned, maximum


@router.get(
    "/assignments",
    response_model=PageResult[SchoolAssignmentOut],
    status_code=200,
    operation_id="listSchoolAssignments",
    summary="全校作业列表与完成率",
)
async def list_school_assignments(
    ctx: ReportCtx, session: Session, params: Annotated[SchoolAssignmentListParams, Query()]
) -> PageResult[SchoolAssignmentOut]:
    """本校全部作业（不限布置者），创建时间新→旧；可按班级、布置教师、创建时间筛。"""
    rows, total = await repo.list_assignments(
        session,
        tenant_id=ctx.tenant_id,
        class_id=params.class_id,
        teacher_id=params.teacher_id,
        since=_aware(params.since),
        until=_aware(params.until),
        limit=params.page_size,
        offset=(params.page - 1) * params.page_size,
    )
    return PageResult[SchoolAssignmentOut](
        items=[assignment_row_out(row) for row in rows], pagination=Pagination.build(params, total)
    )


@router.get(
    "/reports/overview",
    response_model=SchoolOverviewOut,
    status_code=200,
    operation_id="getSchoolReportOverview",
    summary="学校概览：完成率、平均得分率、分数分布、薄弱知识点",
)
async def get_school_report_overview(
    ctx: ReportCtx, session: Session, since: Since = None, until: Until = None
) -> SchoolOverviewOut:
    since, until = _aware(since), _aware(until)
    tenant = ctx.tenant_id
    assignment_count = await repo.count_assignments(session, tenant_id=tenant, since=since, until=until)
    counts = await repo.submission_counts(session, tenant_id=tenant, since=since, until=until)
    totals = [
        row.total for row in await repo.graded_totals(session, tenant_id=tenant, since=since, until=until)
    ]
    cells = await repo.mastery_cells(session, tenant_id=tenant, since=since, until=until)
    earned, maximum = _sums(totals)
    return SchoolOverviewOut(
        assignment_count=assignment_count,
        assigned_count=counts.assigned,
        submitted_count=counts.submitted,
        graded_count=counts.graded,
        completion_rate=to_float(calc.completion_rate(submitted=counts.submitted, assigned=counts.assigned)),
        average_rate=to_float(calc.average_rate(earned=earned, maximum=maximum)),
        distribution=[bucket_out(b) for b in calc.distribution(totals)],
        weak_tags=[weak_tag_out(row) for row in calc.weak_tags(cells)],
    )


@router.get(
    "/reports/classes",
    response_model=SchoolClassesOut,
    status_code=200,
    operation_id="getSchoolReportClasses",
    summary="各班报表：学生数、作业数、完成率、平均得分率、分数分布",
)
async def get_school_report_classes(
    ctx: ReportCtx, session: Session, since: Since = None, until: Until = None
) -> SchoolClassesOut:
    since, until = _aware(since), _aware(until)
    tenant = ctx.tenant_id
    classes = await repo.list_classes(session, tenant_id=tenant, since=since, until=until)
    counts = await repo.submission_counts_by_class(session, tenant_id=tenant, since=since, until=until)
    by_class: dict[UUID, list[calc.GradedTotal]] = {}
    for row in await repo.graded_totals(session, tenant_id=tenant, since=since, until=until):
        by_class.setdefault(row.class_id, []).append(row.total)
    items: list[ClassReportOut] = []
    for info in classes:
        class_totals = by_class.get(info.id, [])
        count = counts.get(info.id, repo.SubmissionCounts())
        earned, maximum = _sums(class_totals)
        items.append(
            ClassReportOut(
                class_id=info.id,
                name=info.name,
                grade=info.grade,
                archived=info.archived,
                student_count=info.student_count,
                assignment_count=info.assignment_count,
                assigned_count=count.assigned,
                submitted_count=count.submitted,
                graded_count=count.graded,
                completion_rate=to_float(
                    calc.completion_rate(submitted=count.submitted, assigned=count.assigned)
                ),
                average_rate=to_float(calc.average_rate(earned=earned, maximum=maximum)),
                distribution=[bucket_out(b) for b in calc.distribution(class_totals)],
            )
        )
    return SchoolClassesOut(items=items)


@router.get(
    "/reports/mastery",
    response_model=SchoolMasteryOut,
    status_code=200,
    operation_id="getSchoolReportMastery",
    summary="知识点掌握热力：班级 × 知识点正确率（仅已评提交）",
)
async def get_school_report_mastery(
    ctx: ReportCtx,
    session: Session,
    class_id: Annotated[UUID | None, Query(alias="classId")] = None,
    since: Since = None,
    until: Until = None,
) -> SchoolMasteryOut:
    since, until = _aware(since), _aware(until)
    tenant = ctx.tenant_id
    classes = await repo.list_classes(session, tenant_id=tenant, since=since, until=until, class_id=class_id)
    if class_id is not None and not classes:
        raise NotFoundError()
    cells = await repo.mastery_cells(session, tenant_id=tenant, since=since, until=until, class_id=class_id)
    matrix = calc.mastery_matrix(cells, [info.id for info in classes])
    return mastery_out(matrix, {info.id: info.name for info in classes}, WEAK_RATE_THRESHOLD)


@router.get(
    "/reports/teachers",
    response_model=SchoolTeachersOut,
    status_code=200,
    operation_id="getSchoolReportTeachers",
    summary="教师使用情况：上传、入库题、组卷、布置作业、模型调用",
)
async def get_school_report_teachers(
    ctx: ReportCtx, session: Session, since: Since = None, until: Until = None
) -> SchoolTeachersOut:
    rows = await repo.teacher_usage(
        session, tenant_id=ctx.tenant_id, since=_aware(since), until=_aware(until)
    )
    return SchoolTeachersOut(items=[teacher_out(row) for row in rows])
