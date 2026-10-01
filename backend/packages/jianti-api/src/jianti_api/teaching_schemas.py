"""``jianti_domains.teaching`` 相关端点的请求 / 响应模型与组装函数（docs/plan/13 §4.1）。

按资源分段，每段对应一个路由模块，后续任务在文件末尾追加各自的段落，保持分段注释的写法：

- 班级（``routers/classes.py``，Task 3）
- 作业（``routers/assignments.py``，Task 4）
- 批改 / 报表（``routers/submissions.py`` 与 ``routers/assignments.py`` 后五个端点，Task 7）

分值出参是 JSON number（``float(Decimal)``，同 ``paper_schemas``）。快照在库里就是 camelCase 字典
（``jianti_adapters.teaching.snapshots``），出参模型 ``model_validate`` 直接吃；题图 ``key`` 在组装前已经
换成预签名 ``url``（``sign_snapshot_assets``），出参里没有对象 key。

不 import 任何路由模块（同 ``bank_schemas`` 的说明）。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
from decimal import Decimal
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import AfterValidator, AwareDatetime, ConfigDict, Field, StringConstraints

from jianti_adapters.db.models.teaching import (
    AssignmentItem,
    GradingRun,
    Student,
    SubmissionAnswer,
    SubmissionScore,
)
from jianti_adapters.teaching.assignments_repository import AssignmentPreview, AssignmentSummary
from jianti_adapters.teaching.review_repository import PublishResult, ReviewTarget, SubmissionRow
from jianti_adapters.teaching.snapshots import SnapshotSigner
from jianti_api.pagination import PageParams
from jianti_api.schemas import CamelModel
from jianti_api.student_schemas import AnswerOut, answer_out
from jianti_domains.enums import (
    AnswerMode,
    AnswerStatus,
    AssetRole,
    AssignmentStatus,
    CommentTemplateKind,
    ExtractionRunStatus,
    GradedBy,
    QuestionType,
    RetryQuestionMode,
    RetryReveal,
    SubmissionStatus,
)
from jianti_domains.identity.accounts import USERNAME_PATTERN
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS
from jianti_domains.teaching.analytics import AssignmentReport
from jianti_domains.teaching.grading import LOW_CONFIDENCE_THRESHOLD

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
    #: 学生自己的真实邮箱；还没绑定（系统占位邮箱）时为 ``None``。
    email: str | None = None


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
    #: 给了就同时为这名学生开通登录账号（用户名即登录名，由系统生成一次性初始密码）；不给则只进花名册。
    username: str | None = Field(default=None, pattern=USERNAME_PATTERN)


class AddedClassStudentOut(ClassStudentOut):
    """``POST /classes/{id}/students`` 的响应：花名册行，外加本次开通账号时的登录凭据。"""

    username: str | None = None
    initial_password: str | None = Field(
        default=None,
        repr=False,
        description="仅当本次请求带了 username、由系统新建账号时才有值（一次性明文，仅本次响应可见）。",
    )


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
    #: 13c：交卷且答案公布后能否重练；缺省开、发布后公布答案、用原题。
    retry_enabled: bool = True
    retry_reveal: RetryReveal = RetryReveal.AFTER_PUBLISHED
    retry_question_mode: RetryQuestionMode = RetryQuestionMode.ORIGINAL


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


class JoinCodeIn(CamelModel):
    enabled: bool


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
    #: 学生能否凭作业码自己领这份作业（教师可随时关）。
    join_code_enabled: bool
    #: 13c：交后重练的设置。
    retry_enabled: bool
    retry_reveal: RetryReveal
    retry_question_mode: RetryQuestionMode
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
        "join_code_enabled": assignment.join_code_enabled,
        "retry_enabled": assignment.retry_enabled,
        "retry_reveal": assignment.retry_reveal,
        "retry_question_mode": assignment.retry_question_mode,
        "classes": [AssignmentClassOut(id=class_id, name=name) for class_id, name in summary.classes],
        "counts": counts_out(summary.counts),
    }


def summary_out(summary: AssignmentSummary) -> AssignmentSummaryOut:
    return AssignmentSummaryOut(**_summary_fields(summary))


async def detail_out(
    signer: SnapshotSigner, summary: AssignmentSummary, items: Sequence[AssignmentItem]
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
                    await signer.sign(item.snapshot, expires=PRESIGN_GET_TTL_SECONDS)
                ),
            )
            for item in items
        ],
    )


# ── 批改 / 报表（docs/plan/13 Task 7，``routers/submissions.py`` 与 ``routers/assignments.py`` 后五个端点）──
#
# 教师视图：快照**不剥离**（含答案、解析、答案图），题图经 ``sign_snapshot_assets`` 签名；作答照片复用学生端的
# ``answer_out``（同一套 ``submissions/`` 对象签名、同一个 ``AnswerOut`` 出参模型）。
# 缺评分行的题（T5：待自动给分的题交卷时不建行）读作 ``score = null``、未确认、需要复核。

#: 整卷评语 / 单题评语上限（旧系统 ≤ 1000 字）。
MAX_TEACHER_COMMENT = 1000

TeacherComment = Annotated[str, Field(max_length=MAX_TEACHER_COMMENT)]


class AiKeyPointOut(CamelModel):
    point: str
    earned: bool


class ScoreOut(CamelModel):
    """一道题的评分（§4.1）。``needsReview`` = 还没分或还没确认；``lowConfidence`` = 自动给分置信度 < 0.7。"""

    score: float | None
    #: ``auto`` 客观题判分、``ai`` 自动给分（含教师采纳后）、``teacher`` 教师改过；没有评分行时为 ``null``。
    graded_by: GradedBy | None
    confirmed: bool
    #: 教师写的单题评语；没有评分行时为 ``null``。
    comment: str | None
    #: 自动给分的原始分（教师改分后仍保留，R2）。
    ai_score: float | None
    ai_comment: str | None
    ai_key_points: list[AiKeyPointOut] | None
    ai_confidence: float | None
    low_confidence: bool
    needs_review: bool


class ReviewStudentOut(CamelModel):
    id: UUID
    name: str
    student_no: str


class GradingStatusOut(CamelModel):
    """这份提交的批改运行（R20）：``failed`` 时批改台显示「自动给分失败：{原因}」+「重新自动给分」。"""

    status: ExtractionRunStatus
    error: str | None
    error_code: str | None


class ReviewItemOut(CamelModel):
    question_id: UUID
    position: int
    max_score: float
    snapshot: AssignmentSnapshotOut
    answer: AnswerOut
    score: ScoreOut


class SubmissionReviewOut(CamelModel):
    id: UUID
    #: 教师侧完整的 7 态（``ai_graded`` 界面文案是「待复核」）。
    status: SubmissionStatus
    student: ReviewStudentOut
    class_name: str
    teacher_comment: str
    total_score: float | None
    grading: GradingStatusOut | None
    items: list[ReviewItemOut]


class SetScoreIn(CamelModel):
    """``0 ≤ score ≤ maxScore``、0.5 的整数倍（否则 422）。``comment`` 不给就不改单题评语。"""

    model_config = ConfigDict(extra="forbid")

    score: float
    comment: TeacherComment | None = None


class UpdateSubmissionCommentIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    teacher_comment: TeacherComment


class AdoptedOut(CamelModel):
    #: 这次采纳了几道题（整题一键采纳时是几份提交）。
    adopted: int


class RejectedOut(CamelModel):
    rejected: int


class RetryGradingOut(CamelModel):
    #: 批改信号是否发出；``false`` 时运行已回到队列，由周期派发兜底。
    queued: bool


class SubmissionRowOut(CamelModel):
    id: UUID
    student: ReviewStudentOut
    class_id: UUID
    class_name: str
    status: SubmissionStatus
    total_score: float | None
    submitted_at: datetime | None
    #: 还需要教师处理的题数（没分或没确认）。
    pending_count: int
    #: 置信度低且还没确认的自动给分题数（红圈）。
    low_confidence_count: int
    #: 自动给分失败（可「重新自动给分」）。
    grading_failed: bool


class QuestionAnswerOut(CamelModel):
    submission_id: UUID
    student: ReviewStudentOut
    status: SubmissionStatus
    answer: AnswerOut
    score: ScoreOut


class QuestionAnswersOut(CamelModel):
    """按题目视图：这道题 + 任教班级里每名学生的作答与分。"""

    item: AssignmentItemOut
    answers: list[QuestionAnswerOut]


class PublishIn(CamelModel):
    """``submissionIds`` 缺省 = 任教班级里这份作业还没发布的全部提交。

    其中 ``reviewed`` 的发布，其余跳过。
    """

    model_config = ConfigDict(extra="forbid")

    submission_ids: Annotated[list[UUID], AfterValidator(_dedupe)] | None = None


class PublishSkippedOut(CamelModel):
    submission_id: UUID
    reason: Literal["not_reviewed"]


class PublishOut(CamelModel):
    published: int
    skipped: list[PublishSkippedOut]


class ReportStudentOut(CamelModel):
    student_id: UUID
    name: str
    earned: float
    maximum: float
    rate: float


class ReportQuestionOut(CamelModel):
    question_id: UUID
    position: int
    earned: float
    maximum: float
    #: 没有已评提交（或 0 分题）时为 ``null``——「暂无数据」，不是 0%，也不算薄弱。
    rate: float | None


class ReportTagOut(CamelModel):
    tag: str
    earned: float
    maximum: float
    #: 同 ``ReportQuestionOut.rate``：没有数据时为 ``null``，排在最后。
    rate: float | None


class AssignmentReportOut(CamelModel):
    """班级报表（R23）：只统计 ``reviewed`` + ``published``；``classAverageRate`` 没有已评提交时为 ``null``，
    每题 / 每个知识点的 ``rate`` 在没有可算的数据时同样为 ``null``。

    学生按得分降序（同分按姓名码位）；前端展示时再用 ``Intl.Collator("zh-CN")`` 排同分者。知识点按正确率升序、
    ``null`` 排最后；``weakQuestionIds`` = 正确率 < 0.7 的题（``null`` 的题不算）。
    """

    assigned_count: int
    graded_count: int
    class_average_rate: float | None
    students: list[ReportStudentOut]
    questions: list[ReportQuestionOut]
    tags: list[ReportTagOut]
    weak_question_ids: list[UUID]


def _float(value: Any) -> float | None:
    return None if value is None else float(value)


def score_out(row: SubmissionScore | None) -> ScoreOut:
    """评分行 → ``ScoreOut``；缺行（T5 不建行的待自动给分题）= 没分、未确认、需要复核。"""
    if row is None:
        return ScoreOut(
            score=None,
            graded_by=None,
            confirmed=False,
            comment=None,
            ai_score=None,
            ai_comment=None,
            ai_key_points=None,
            ai_confidence=None,
            low_confidence=False,
            needs_review=True,
        )
    confidence = None if row.ai_confidence is None else Decimal(row.ai_confidence)
    key_points = None
    if row.ai_key_points is not None:
        key_points = [
            AiKeyPointOut(point=str(point.get("point", "")), earned=bool(point.get("earned")))
            for point in row.ai_key_points
            if isinstance(point, Mapping)
        ]
    return ScoreOut(
        score=_float(row.score),
        graded_by=row.graded_by,
        confirmed=row.confirmed_at is not None,
        comment=row.comment,
        ai_score=_float(row.ai_score),
        ai_comment=row.ai_comment,
        ai_key_points=key_points,
        ai_confidence=_float(confidence),
        low_confidence=confidence is not None and confidence < LOW_CONFIDENCE_THRESHOLD,
        needs_review=row.score is None or row.confirmed_at is None,
    )


def review_student_out(student: Student) -> ReviewStudentOut:
    return ReviewStudentOut(id=student.id, name=student.name, student_no=student.student_no)


async def teacher_snapshot_out(signer: SnapshotSigner, snapshot: Mapping[str, Any]) -> AssignmentSnapshotOut:
    return AssignmentSnapshotOut.model_validate(await signer.sign(snapshot, expires=PRESIGN_GET_TTL_SECONDS))


async def item_out(signer: SnapshotSigner, item: AssignmentItem) -> AssignmentItemOut:
    return AssignmentItemOut(
        question_id=item.question_id,
        position=item.position,
        max_score=float(item.max_score),
        snapshot=await teacher_snapshot_out(signer, item.snapshot),
    )


async def submission_review_out(
    store: StoragePort,
    target: ReviewTarget,
    items: Sequence[AssignmentItem],
    answers: Mapping[UUID, SubmissionAnswer],
    scores: Mapping[UUID, SubmissionScore],
    run: GradingRun | None,
    *,
    signer: SnapshotSigner,
) -> SubmissionReviewOut:
    submission = target.submission
    return SubmissionReviewOut(
        id=submission.id,
        status=submission.status,
        student=review_student_out(target.student),
        class_name=target.class_name,
        teacher_comment=submission.teacher_comment,
        total_score=_float(submission.total_score),
        grading=(
            None
            if run is None
            else GradingStatusOut(status=run.status, error=run.error, error_code=run.error_code)
        ),
        items=[
            ReviewItemOut(
                question_id=item.question_id,
                position=item.position,
                max_score=float(item.max_score),
                snapshot=await teacher_snapshot_out(signer, item.snapshot),
                answer=await answer_out(store, answers.get(item.question_id)),
                score=score_out(scores.get(item.question_id)),
            )
            for item in items
        ],
    )


def submission_row_out(row: SubmissionRow) -> SubmissionRowOut:
    submission = row.submission
    return SubmissionRowOut(
        id=submission.id,
        student=review_student_out(row.student),
        class_id=submission.class_id,
        class_name=row.class_name,
        status=submission.status,
        total_score=_float(submission.total_score),
        submitted_at=submission.submitted_at,
        pending_count=row.pending_count,
        low_confidence_count=row.low_confidence_count,
        grading_failed=row.grading_failed,
    )


def publish_out(result: PublishResult) -> PublishOut:
    return PublishOut(
        published=result.published,
        skipped=[
            PublishSkippedOut(submission_id=submission_id, reason="not_reviewed")
            for submission_id, _ in result.skipped
        ],
    )


def report_out(report: AssignmentReport) -> AssignmentReportOut:
    return AssignmentReportOut(
        assigned_count=report.assigned_count,
        graded_count=report.graded_count,
        class_average_rate=_float(report.class_average_rate),
        students=[
            ReportStudentOut(
                student_id=row.student_id,
                name=row.name,
                earned=float(row.earned),
                maximum=float(row.maximum),
                rate=float(row.rate),
            )
            for row in report.students
        ],
        questions=[
            ReportQuestionOut(
                question_id=row.question_id,
                position=row.position,
                earned=float(row.earned),
                maximum=float(row.maximum),
                rate=_float(row.rate),
            )
            for row in report.questions
        ],
        tags=[
            ReportTagOut(
                tag=row.tag, earned=float(row.earned), maximum=float(row.maximum), rate=_float(row.rate)
            )
            for row in report.tags
        ],
        weak_question_ids=list(report.weak_question_ids),
    )


# ── 评语模板（``routers/comment_templates.py``，13 追加需求）─────────────────────────────────
#
# 文字的规范化与长度 / 控制字符校验在 ``jianti_domains.teaching.comment_templates.normalize_template_text``
# （业务 422 ``validation_failed``）；这里只挡明显的超大载荷，不重复一份规则。


class CommentTemplateOut(CamelModel):
    """一条评语模板。内置预设 ``id = null``、``builtin = true``；本人的 ``builtin = false``。"""

    id: UUID | None
    kind: CommentTemplateKind
    text: str
    builtin: bool


class CommentTemplateListOut(CamelModel):
    items: list[CommentTemplateOut]


class CommentTemplateCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    kind: CommentTemplateKind
    text: str = Field(max_length=1000)


class CommentTemplateUpdateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(max_length=1000)


__all__ = [
    "MAX_ASSIGNMENT_CLASSES",
    "MAX_TEACHER_COMMENT",
    "AdoptedOut",
    "AiKeyPointOut",
    "AssignmentClassOut",
    "AssignmentCountsOut",
    "AssignmentCreateIn",
    "AssignmentDetailOut",
    "AssignmentItemOut",
    "AssignmentListParams",
    "AssignmentPreviewOut",
    "AssignmentReportOut",
    "AssignmentSnapshotOut",
    "AssignmentSummaryOut",
    "CommentTemplateCreateIn",
    "CommentTemplateListOut",
    "CommentTemplateOut",
    "CommentTemplateUpdateIn",
    "GradingStatusOut",
    "PublishIn",
    "PublishOut",
    "PublishSkippedOut",
    "QuestionAnswerOut",
    "QuestionAnswersOut",
    "RejectedOut",
    "ReportQuestionOut",
    "ReportStudentOut",
    "ReportTagOut",
    "RetryGradingOut",
    "ReviewItemOut",
    "ReviewStudentOut",
    "ScoreOut",
    "SetScoreIn",
    "SnapshotAssetOut",
    "SnapshotMaterialAssetOut",
    "SnapshotMaterialOut",
    "SnapshotOptionOut",
    "SubmissionReviewOut",
    "SubmissionRowOut",
    "UpdateSubmissionCommentIn",
    "counts_out",
    "detail_out",
    "item_out",
    "preview_out",
    "publish_out",
    "report_out",
    "review_student_out",
    "score_out",
    "submission_review_out",
    "submission_row_out",
    "summary_out",
    "teacher_snapshot_out",
]
