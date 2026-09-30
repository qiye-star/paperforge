"""学校级报表的入参 / 出参（阶段 14 Wave C · C4）。

比率一律 4 位小数的 ``float``；没有数据（分母为 0）是 ``null``，绝不是 0。
"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import Query

from jianti_adapters.teaching.school_report_repository import AssignmentListRow, TeacherUsage
from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel
from jianti_domains.enums import AssignmentStatus
from jianti_domains.teaching.school_reports import (
    DistributionBucket,
    MasteryMatrix,
    TagRate,
    completion_rate,
)


def to_float(value: Decimal | None) -> float | None:
    return None if value is None else float(value)


class SchoolAssignmentListParams(PageParams):
    """``GET /school/assignments`` 的全部 query 参数。排序固定（创建时间新→旧），``sort`` 传了忽略。"""

    class_id: Annotated[UUID | None, Query(alias="classId")] = None
    teacher_id: Annotated[UUID | None, Query(alias="teacherId")] = None
    since: Annotated[datetime | None, Query()] = None
    until: Annotated[datetime | None, Query()] = None


class SchoolAssignmentTeacherOut(CamelModel):
    id: UUID
    name: str | None


class SchoolAssignmentClassOut(CamelModel):
    id: UUID
    name: str


class SchoolAssignmentOut(CamelModel):
    id: UUID
    title: str
    #: 布置者（``assignments.created_by``）；账号已删则为 ``null``。
    teacher: SchoolAssignmentTeacherOut | None
    classes: list[SchoolAssignmentClassOut]
    due_at: datetime | None
    status: AssignmentStatus
    created_at: datetime
    assigned_count: int
    submitted_count: int
    graded_count: int
    completion_rate: float | None


def assignment_row_out(row: AssignmentListRow) -> SchoolAssignmentOut:
    return SchoolAssignmentOut(
        id=row.id,
        title=row.title,
        teacher=None
        if row.teacher_id is None
        else SchoolAssignmentTeacherOut(id=row.teacher_id, name=row.teacher_name),
        classes=[SchoolAssignmentClassOut(id=cls_id, name=name) for cls_id, name in row.classes],
        due_at=row.due_at,
        status=row.status,
        created_at=row.created_at,
        assigned_count=row.counts.assigned,
        submitted_count=row.counts.submitted,
        graded_count=row.counts.graded,
        completion_rate=to_float(
            completion_rate(submitted=row.counts.submitted, assigned=row.counts.assigned)
        ),
    )


class DistributionBucketOut(CamelModel):
    label: str
    #: 得分率 ×100 的闭区间 ``[lower, upper]``。
    lower: int
    upper: int
    count: int


def bucket_out(bucket: DistributionBucket) -> DistributionBucketOut:
    return DistributionBucketOut(
        label=bucket.label, lower=bucket.lower, upper=bucket.upper, count=bucket.count
    )


class WeakTagOut(CamelModel):
    tag: str
    earned: float
    maximum: float
    rate: float | None


def weak_tag_out(row: TagRate) -> WeakTagOut:
    return WeakTagOut(
        tag=row.tag, earned=float(row.earned), maximum=float(row.maximum), rate=to_float(row.rate)
    )


class SchoolOverviewOut(CamelModel):
    assignment_count: int
    assigned_count: int
    submitted_count: int
    graded_count: int
    completion_rate: float | None
    #: Σ得分 / Σ满分（已评提交）；没有已评提交 → ``null``。
    average_rate: float | None
    distribution: list[DistributionBucketOut]
    weak_tags: list[WeakTagOut]


class ClassReportOut(CamelModel):
    class_id: UUID
    name: str
    grade: str
    archived: bool
    student_count: int
    assignment_count: int
    assigned_count: int
    submitted_count: int
    graded_count: int
    completion_rate: float | None
    average_rate: float | None
    distribution: list[DistributionBucketOut]


class SchoolClassesOut(CamelModel):
    items: list[ClassReportOut]


class MasteryCellOut(CamelModel):
    tag: str
    earned: float
    maximum: float
    #: 该班没有这个知识点的已评数据 → ``null``（不是 0）。
    rate: float | None
    weak: bool


class MasteryRowOut(CamelModel):
    class_id: UUID
    name: str
    #: 与 ``tags`` 逐列对齐。
    cells: list[MasteryCellOut]


class SchoolMasteryOut(CamelModel):
    #: 正确率低于该值算薄弱。
    weak_threshold: float
    #: 列：按全校合计正确率升序（最弱在前）。
    tags: list[str]
    rows: list[MasteryRowOut]


def mastery_out(matrix: MasteryMatrix, names: dict[UUID, str], threshold: Decimal) -> SchoolMasteryOut:
    return SchoolMasteryOut(
        weak_threshold=float(threshold),
        tags=list(matrix.tags),
        rows=[
            MasteryRowOut(
                class_id=row.class_id,
                name=names[row.class_id],
                cells=[
                    MasteryCellOut(
                        tag=cell.tag,
                        earned=float(cell.earned),
                        maximum=float(cell.maximum),
                        rate=to_float(cell.rate),
                        weak=cell.weak,
                    )
                    for cell in row.cells
                ],
            )
            for row in matrix.rows
        ],
    )


class TeacherUsageOut(CamelModel):
    user_id: UUID
    name: str
    role: str
    status: str
    #: 上传的文档数（``documents.created_by``；不含变式合成文档）。
    upload_count: int
    #: 入库题数：题库卡片里、有效创建者是本人的题
    #: （``COALESCE(questions.created_by, documents.created_by)``）。
    banked_question_count: int
    paper_count: int
    assignment_count: int
    model_call_count: int
    #: 有单价的调用花费合计（元）；没有带价调用 → ``null``。
    model_cost_cny: float | None


class SchoolTeachersOut(CamelModel):
    items: list[TeacherUsageOut]


def teacher_out(row: TeacherUsage) -> TeacherUsageOut:
    return TeacherUsageOut(
        user_id=row.user_id,
        name=row.display_name,
        role=str(row.role),
        status=row.status,
        upload_count=row.uploads,
        banked_question_count=row.banked_questions,
        paper_count=row.papers,
        assignment_count=row.assignments,
        model_call_count=row.model_calls,
        model_cost_cny=to_float(row.cost_cny),
    )
