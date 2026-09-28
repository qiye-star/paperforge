"""``jianti_domains.teaching`` 相关端点的请求 / 响应模型与组装函数（docs/plan/13 §4.1）。

按资源分段，每段对应一个路由模块，后续任务在文件末尾追加各自的段落，保持分段注释的写法：

- 班级（``routers/classes.py``，Task 3）
- 作业（``routers/assignments.py``，Task 4）
- 批改 / 报表（Task 7 起）

分值出参是 JSON number（``float(Decimal)``，同 ``paper_schemas``）。快照在库里就是 camelCase 字典
（``jianti_adapters.teaching.snapshots``），出参模型 ``model_validate`` 直接吃；题图 ``key`` 在组装前已经
换成预签名 ``url``（``sign_snapshot_assets``），出参里没有对象 key。

不 import 任何路由模块（同 ``bank_schemas`` 的说明）。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Annotated, Any
from uuid import UUID

from pydantic import AfterValidator, AwareDatetime, ConfigDict, Field, StringConstraints

from jianti_adapters.db.models.teaching import AssignmentItem
from jianti_adapters.teaching.assignments_repository import AssignmentPreview, AssignmentSummary
from jianti_adapters.teaching.snapshots import sign_snapshot_assets
from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel
from jianti_domains.enums import (
    AnswerMode,
    AnswerStatus,
    AssetRole,
    AssignmentStatus,
    QuestionType,
    SubmissionStatus,
)
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS

# ── 班级（Task 3，``routers/classes.py``）───────────────────────────────────


class ClassSummaryOut(CamelModel):
    """列表 / 建班 / 改班的响应。``myRole`` 是当前账号在这个班的任教角色

    （``lead``/``assistant``），当前账号不在该班的 ``class_teachers`` 里（比如学校管理员
    看别人任教的班）时是 ``None``——前端据此判断"编辑权限"以外的"是否是我的班"标签。
    """

    id: UUID
    name: str
    grade: str
    subject: str
    school_year: str
    archived: bool
    student_count: int
    my_role: str | None = None


class ClassStudentAccountOut(CamelModel):
    """班内学生行挂的已关联账号（没关联时整个 ``account`` 字段是 ``None``，不是这个模型的实例）。"""

    user_id: UUID
    display_name: str


class ClassStudentOut(CamelModel):
    """建 / 删 / 关联账号三个端点，以及班级详情里 ``students`` 数组的每一项。"""

    id: UUID
    student_no: str
    name: str
    seat_number: str | None
    account: ClassStudentAccountOut | None


class ClassDetailOut(ClassSummaryOut):
    students: list[ClassStudentOut]


class StudentAccountOut(CamelModel):
    """``GET /classes/student-accounts``：本租户 ``role=student`` 的成员，供教师挑选来关联

    到花名册行。``linked_student_id`` 非空说明这个账号已经关联了某个学生档案（前端据此
    禁用重复关联、或提示"已关联"）。
    """

    user_id: UUID
    display_name: str
    email: str | None
    linked_student_id: UUID | None


class ClassCreateRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=40)
    grade: str = Field(min_length=1, max_length=20)
    subject: str = Field(min_length=1, max_length=20, default="数学")
    school_year: str = Field(min_length=1, max_length=20)


class ClassUpdateRequest(CamelModel):
    """全部字段可选——只传其中几个就只改那几项。``archived`` 用 ``is not None`` 判断是否要改

    （不像 ``question_folders.py`` 的 ``parent_id`` 那样需要区分"缺省"与"显式 null"：这里
    没有哪个字段的"清空"语义等于 ``None``，任何一个字段传了就一定是有意义的新值）。
    """

    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=40)
    grade: str | None = Field(default=None, min_length=1, max_length=20)
    subject: str | None = Field(default=None, min_length=1, max_length=20)
    school_year: str | None = Field(default=None, min_length=1, max_length=20)
    archived: bool | None = None


class AddClassStudentRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    student_no: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=40)
    seat_number: str | None = Field(default=None, max_length=10)


class LinkStudentAccountRequest(CamelModel):
    """``userId: null`` 解除关联，非空则关联到该账号（须为本租户 ``role=student`` 且未关联

    其他学生行）。
    """

    model_config = ConfigDict(extra="forbid")
    user_id: UUID | None


# ── 作业（docs/plan/13 Task 4）────────────────────────────────────────────────

#: 布置一次 1~20 个班（docs/plan/13 全局约束）。
MAX_ASSIGNMENT_CLASSES = 20


def _dedupe(values: list[UUID]) -> list[UUID]:
    """保序去重：顺序有意义——同时在几个班的学生挂在最靠前的那个班下（R16）。"""
    return list(dict.fromkeys(values))


AssignmentTitle = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class AssignmentCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    paper_id: UUID
    title: AssignmentTitle
    #: 1~20 个任教班级，保序去重；任何一个不是自己任教（或已归档）的，整批 404。
    class_ids: Annotated[
        list[UUID], Field(min_length=1, max_length=MAX_ASSIGNMENT_CLASSES), AfterValidator(_dedupe)
    ]
    due_at: AwareDatetime | None = None
    answer_mode: AnswerMode
    #: D5：多选题少选且没有选错得一半分。
    partial_credit_multiple: bool = False
    #: 试卷里有缺标准答案的题时必须显式确认，否则 409 ``assignment_missing_answers``。
    acknowledge_missing_answers: bool = False


class AssignmentListParams(PageParams):
    """``GET /assignments`` 的全部 query 参数（见 ``pagination.py`` 的说明）。

    排序固定，``sort`` 传了就 422。
    """

    status: AssignmentStatus | None = None


class AssignmentPreviewOut(CamelModel):
    question_count: int
    total_score: float
    missing_answer_count: int
    #: 缺标准答案的卷面题号（``"1"`` 起，卷面题序）。
    missing_answer_numbers: list[str]
    #: 解答题数（布置确认框「约 N 道主观题将自动给分」，R24）。
    subjective_count: int


class AssignmentClassOut(CamelModel):
    id: UUID
    name: str


class AssignmentCountsOut(CamelModel):
    """任教班级下的提交按教师视角折叠（R1）：``grading`` = 已交 + 自动给分中，
    ``toReview`` = 待复核（``ai_graded``）。
    """

    assigned: int
    in_progress: int
    grading: int
    to_review: int
    reviewed: int
    published: int


class AssignmentSummaryOut(CamelModel):
    id: UUID
    title: str
    #: 8 位作业码。
    code: str
    status: AssignmentStatus
    answer_mode: AnswerMode
    due_at: datetime | None
    total_score: float
    partial_credit_multiple: bool
    #: 只列自己任教的班（R21），按班名排序。
    classes: list[AssignmentClassOut]
    counts: AssignmentCountsOut


class SnapshotOptionOut(CamelModel):
    key: str
    content: str


class SnapshotAssetOut(CamelModel):
    role: AssetRole
    option_key: str | None
    #: 预签名下载 URL（300 秒）。
    url: str
    width: int | None
    height: int | None


class SnapshotMaterialAssetOut(CamelModel):
    url: str
    width: int | None
    height: int | None


class SnapshotMaterialOut(CamelModel):
    id: UUID
    #: 打印卷上的「阅读材料（第 x～y 题）」。
    title: str
    content: str | None
    assets: list[SnapshotMaterialAssetOut]


class AssignmentSnapshotOut(CamelModel):
    """布置时刻的题目快照（含答案 / 解析，教师视图；R18）。"""

    number: str
    type: QuestionType
    stem: str
    options: list[SnapshotOptionOut]
    answer: str | None
    analysis: str | None
    answer_status: AnswerStatus
    tags: list[str]
    section_id: str
    assets: list[SnapshotAssetOut]
    material: SnapshotMaterialOut | None


class AssignmentItemOut(CamelModel):
    question_id: UUID
    position: int
    max_score: float
    snapshot: AssignmentSnapshotOut


class AssignmentDetailOut(AssignmentSummaryOut):
    items: list[AssignmentItemOut]


def preview_out(preview: AssignmentPreview) -> AssignmentPreviewOut:
    return AssignmentPreviewOut(
        question_count=preview.question_count,
        total_score=float(preview.total_score),
        missing_answer_count=len(preview.missing_answer_numbers),
        missing_answer_numbers=list(preview.missing_answer_numbers),
        subjective_count=preview.subjective_count,
    )


def counts_out(counts: Mapping[SubmissionStatus, int]) -> AssignmentCountsOut:
    def count(*statuses: SubmissionStatus) -> int:
        return sum(counts.get(status, 0) for status in statuses)

    return AssignmentCountsOut(
        assigned=count(SubmissionStatus.ASSIGNED),
        in_progress=count(SubmissionStatus.IN_PROGRESS),
        grading=count(SubmissionStatus.SUBMITTED, SubmissionStatus.AI_GRADING),
        to_review=count(SubmissionStatus.AI_GRADED),
        reviewed=count(SubmissionStatus.REVIEWED),
        published=count(SubmissionStatus.PUBLISHED),
    )


def _summary_fields(summary: AssignmentSummary) -> dict[str, Any]:
    assignment = summary.assignment
    return {
        "id": assignment.id,
        "title": assignment.title,
        "code": assignment.assignment_code,
        "status": assignment.status,
        "answer_mode": assignment.answer_mode,
        "due_at": assignment.due_at,
        "total_score": float(assignment.total_score),
        "partial_credit_multiple": assignment.partial_credit_multiple,
        "classes": [AssignmentClassOut(id=class_id, name=name) for class_id, name in summary.classes],
        "counts": counts_out(summary.counts),
    }


def summary_out(summary: AssignmentSummary) -> AssignmentSummaryOut:
    return AssignmentSummaryOut(**_summary_fields(summary))


async def detail_out(
    store: StoragePort, summary: AssignmentSummary, items: Sequence[AssignmentItem]
) -> AssignmentDetailOut:
    """摘要 + 题目（完整快照，题图签成 300 秒的 URL）。"""
    return AssignmentDetailOut(
        **_summary_fields(summary),
        items=[
            AssignmentItemOut(
                question_id=item.question_id,
                position=item.position,
                max_score=float(item.max_score),
                snapshot=AssignmentSnapshotOut.model_validate(
                    await sign_snapshot_assets(store, item.snapshot, expires=PRESIGN_GET_TTL_SECONDS)
                ),
            )
            for item in items
        ],
    )


__all__ = [
    "MAX_ASSIGNMENT_CLASSES",
    "AssignmentClassOut",
    "AssignmentCountsOut",
    "AssignmentCreateIn",
    "AssignmentDetailOut",
    "AssignmentItemOut",
    "AssignmentListParams",
    "AssignmentPreviewOut",
    "AssignmentSnapshotOut",
    "AssignmentSummaryOut",
    "SnapshotAssetOut",
    "SnapshotMaterialAssetOut",
    "SnapshotMaterialOut",
    "SnapshotOptionOut",
    "counts_out",
    "detail_out",
    "preview_out",
    "summary_out",
]
