"""学生端（``/student``）的请求 / 响应模型与组装函数（docs/plan/13 §4.1「学生」）。

**发布前不泄露答案**在这一层有两道保险：

1. 题目一律经 ``jianti_adapters.teaching.snapshots.strip_snapshot_for_student``（白名单投影到嵌套的每一项）
   再签名——作答视图里连答案图的 URL 都签不出来；成绩页（发布之后）才用 ``result_snapshot_for_student``。
2. 出参模型本身就没有 ``answer``/``analysis``/``answerStatus`` 字段（``StudentQuestionOut``）：
   就算上游多给了，Pydantic 序列化时也不会带出去。分数只在 ``published`` 时填
   （``MyAssignmentOut.totalScore``），其余为 ``null``。

学生的状态一律是折叠后的 4 个（``student_view_status``，R1）：学生看不到「待复核」「已复核」
这些教师侧的中间态。

题图与作答照片都签 300 秒的预签名 URL（``PRESIGN_GET_TTL_SECONDS``）。学生无权读 ``documents/`` 前缀，所以题图
不走 ``/files/url``：路由先按提交归属校验，再在这里签（R18）。作答照片是这份提交自己的 ``submissions/`` 对象。

不 import 任何路由模块（同 ``teaching_schemas`` 的说明）。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Annotated, Any, Final, Literal
from uuid import UUID

from pydantic import ConfigDict, Field, StringConstraints

from jianti_adapters.db.models.teaching import AssignmentItem, SubmissionAnswer, SubmissionScore
from jianti_adapters.teaching.answers_repository import MySubmission, MySubmissionSummary, answer_payload
from jianti_adapters.teaching.snapshots import (
    SnapshotSigner,
    result_snapshot_for_student,
    strip_snapshot_for_student,
)
from jianti_api.schemas import CamelModel
from jianti_core.errors import InvalidStorageKeyError
from jianti_domains.enums import AnswerMode, AssetRole, GradedBy, QuestionType, SubmissionStatus
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS, Bucket, SubmissionKey, parse_key
from jianti_domains.teaching.submission_state import student_view_status

#: 一次保存最多多少道题的草稿（§4.1：1~200 条）。
MAX_DRAFTS_PER_SAVE: Final = 200
#: 一道题的文字作答上限（§4.1：≤ 5000 字）。
MAX_ANSWER_TEXT: Final = 5000

StudentStatus = Literal["assigned", "in_progress", "grading", "published"]


# ── 题目（剥离后）─────────────────────────────────────────────────────────


class StudentOptionOut(CamelModel):
    key: str
    content: str


class StudentAssetOut(CamelModel):
    """作答视图里只有 ``question``/``option`` 两种；成绩页（``ResultQuestionOut``）还可能有 ``answer``。"""

    role: AssetRole
    option_key: str | None
    #: 预签名下载 URL（300 秒）。
    url: str
    width: int | None
    height: int | None


class StudentMaterialAssetOut(CamelModel):
    url: str
    width: int | None
    height: int | None


class StudentMaterialOut(CamelModel):
    #: 打印卷上的「阅读材料（第 x～y 题）」；``strip_snapshot_for_student`` 剥离时可能没有标题
    #: （``material.get("title")``），所以是可空的——与 ``question_snapshots.py`` 的错题本/练习
    #: 视图共用这一份定义（那边固定按 ``material_title(n, n)`` 生成，恒非空，属于本类型的子集）。
    title: str | None
    content: str | None
    assets: list[StudentMaterialAssetOut]


class StudentQuestionOut(CamelModel):
    """作答视图的题目：**不含** ``answer``/``analysis``/``answerStatus``/答案图（§4.1）。"""

    number: str
    type: QuestionType
    stem: str
    options: list[StudentOptionOut]
    assets: list[StudentAssetOut]
    material: StudentMaterialOut | None


class ResultQuestionOut(StudentQuestionOut):
    """成绩页的题目（发布之后）：多出标准答案与解析；无标准答案的题 ``answer`` 为 ``null``。"""

    answer: str | None
    analysis: str | None


# ── 作答 ────────────────────────────────────────────────────────────────────


class AnswerImageOut(CamelModel):
    #: 对象 key（删除这张照片时原样带回 ``?key=``）。
    key: str
    url: str


class AnswerOut(CamelModel):
    """一道题的作答。没作答过的题四个字段都是空（``answeredAt = null``）。"""

    choice_keys: list[str] | None
    text: str | None
    images: list[AnswerImageOut]
    answered_at: datetime | None


class MyAssignmentOut(CamelModel):
    submission_id: UUID
    assignment_id: UUID
    title: str
    due_at: datetime | None
    answer_mode: AnswerMode
    status: StudentStatus
    #: 只在 ``published`` 时有值——批改中的分数（哪怕客观题已经判完）学生看不到。
    total_score: float | None
    #: 这份作业的满分。
    max_score: float
    submitted_at: datetime | None
    #: 作业已被教师关闭（不能再作答）。
    closed: bool
    #: 已过截止时间（不能再作答）。
    past_due: bool
    #: 这份作业的题数。
    question_count: int
    #: 自己已有作答内容的题数（选项非空 / 文字非空白 / 有照片，任一即算；与交卷时的判定同一口径）。
    answered_count: int
    #: 老师开着「交后重练」；是否已解锁（已交且答案已公布）要问重练记录接口。
    retry_enabled: bool


class MySubmissionItemOut(CamelModel):
    question_id: UUID
    position: int
    max_score: float
    question: StudentQuestionOut
    answer: AnswerOut


class JoinByCodeIn(CamelModel):
    code: Annotated[str, StringConstraints(min_length=1, max_length=32)]


class JoinByCodeOut(CamelModel):
    #: 领到（或本来就有）的那份提交，前端拿它跳到作答页。
    submission_id: UUID
    assignment_id: UUID
    title: str
    #: 之前已经有这份作业（教师按班级布置到、或早先领过）。
    already_joined: bool


class MySubmissionOut(CamelModel):
    id: UUID
    status: StudentStatus
    title: str
    answer_mode: AnswerMode
    due_at: datetime | None
    past_due: bool
    closed: bool
    items: list[MySubmissionItemOut]


ChoiceKey = Annotated[str, StringConstraints(min_length=1, max_length=8)]


class AnswerDraftIn(CamelModel):
    """一道题的草稿。字段**没给**表示这次不改这一项；给了 ``null`` / 空列表 / 空串表示清空。"""

    model_config = ConfigDict(extra="forbid")

    question_id: UUID
    choice_keys: Annotated[list[ChoiceKey], Field(max_length=26)] | None = None
    text: Annotated[str, Field(max_length=MAX_ANSWER_TEXT)] | None = None


class SaveAnswersIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    answers: Annotated[list[AnswerDraftIn], Field(min_length=1, max_length=MAX_DRAFTS_PER_SAVE)]


class SaveAnswersOut(CamelModel):
    saved_at: datetime


class ConfirmAnswerImageIn(CamelModel):
    """上传票据签发时服务端拼出的 key 原样带回；宽高必须**等于**实际像素（前端按压缩后的画布尺寸声明）。"""

    model_config = ConfigDict(extra="forbid")

    key: str
    content_type: str
    width: int = Field(gt=0)
    height: int = Field(gt=0)


class SubmitResultOut(CamelModel):
    #: 交卷后学生侧状态（恒为 ``grading``：客观题判完也要等教师复核发布）。
    status: StudentStatus
    #: 交卷时就定了分的题数（客观题判分 + 空白题 0 分）。
    auto_scored_count: int
    #: 还要等自动给分或教师打分的题数。
    pending_count: int


# ── 成绩（发布之后）───────────────────────────────────────────────────────


class KeyPointOut(CamelModel):
    point: str
    earned: bool


class MyResultItemOut(CamelModel):
    question_id: UUID
    position: int
    max_score: float
    question: ResultQuestionOut
    answer: AnswerOut
    score: float | None
    #: 这道题的评语：教师写的优先；教师采纳了自动给分（``gradedBy = ai``）时退回自动给分的评语。
    comment: str | None
    #: 得分要点（只在采纳了自动给分时有）。
    key_points: list[KeyPointOut] | None


class MyResultOut(CamelModel):
    title: str
    total_score: float | None
    max_score: float
    teacher_comment: str
    items: list[MyResultItemOut]


# ── 组装 ────────────────────────────────────────────────────────────────────


def view_status(status: SubmissionStatus) -> StudentStatus:
    return student_view_status(status)


def my_assignment_out(row: MySubmissionSummary, *, now: datetime) -> MyAssignmentOut:
    record = row.record
    submission, assignment = record.submission, record.assignment
    published = submission.status is SubmissionStatus.PUBLISHED
    return MyAssignmentOut(
        submission_id=submission.id,
        assignment_id=assignment.id,
        title=assignment.title,
        due_at=assignment.due_at,
        answer_mode=assignment.answer_mode,
        status=view_status(submission.status),
        total_score=(
            float(submission.total_score) if published and submission.total_score is not None else None
        ),
        max_score=float(assignment.total_score),
        submitted_at=submission.submitted_at,
        closed=record.closed(),
        past_due=record.past_due(now),
        question_count=row.question_count,
        answered_count=row.answered_count,
        retry_enabled=assignment.retry_enabled,
    )


def _submission_image_key(key: str) -> bool:
    try:
        return isinstance(parse_key(key), SubmissionKey)
    except InvalidStorageKeyError:
        return False


async def answer_out(store: StoragePort, row: SubmissionAnswer | None) -> AnswerOut:
    payload = answer_payload(row)
    keys = [key for key in payload["image_keys"] if _submission_image_key(key)]
    urls = [
        await store.presigned_get(key, bucket=Bucket.UPLOADS, expires=PRESIGN_GET_TTL_SECONDS) for key in keys
    ]
    return AnswerOut(
        choice_keys=payload["choice_keys"],
        text=payload["text"],
        images=[AnswerImageOut(key=key, url=url) for key, url in zip(keys, urls, strict=True)],
        answered_at=payload["answered_at"],
    )


async def student_question_out(signer: SnapshotSigner, snapshot: Mapping[str, Any]) -> StudentQuestionOut:
    signed = await signer.sign(strip_snapshot_for_student(snapshot), expires=PRESIGN_GET_TTL_SECONDS)
    return StudentQuestionOut.model_validate(signed)


async def my_submission_out(
    store: StoragePort,
    record: MySubmission,
    items: Sequence[AssignmentItem],
    answers: Mapping[UUID, SubmissionAnswer],
    *,
    now: datetime,
    signer: SnapshotSigner,
) -> MySubmissionOut:
    submission, assignment = record.submission, record.assignment
    return MySubmissionOut(
        id=submission.id,
        status=view_status(submission.status),
        title=assignment.title,
        answer_mode=assignment.answer_mode,
        due_at=assignment.due_at,
        past_due=record.past_due(now),
        closed=record.closed(),
        items=[
            MySubmissionItemOut(
                question_id=item.question_id,
                position=item.position,
                max_score=float(item.max_score),
                question=await student_question_out(signer, item.snapshot),
                answer=await answer_out(store, answers.get(item.question_id)),
            )
            for item in items
        ],
    )


def _item_feedback(score: SubmissionScore | None) -> tuple[str | None, list[KeyPointOut] | None]:
    if score is None:
        return None, None
    adopted_ai = score.graded_by is GradedBy.AI
    comment = score.comment or (score.ai_comment if adopted_ai else None) or None
    key_points = None
    if adopted_ai and score.ai_key_points:
        key_points = [
            KeyPointOut(point=str(point.get("point", "")), earned=bool(point.get("earned")))
            for point in score.ai_key_points
            if isinstance(point, Mapping)
        ]
    return comment, key_points


async def my_result_out(
    store: StoragePort,
    record: MySubmission,
    items: Sequence[AssignmentItem],
    answers: Mapping[UUID, SubmissionAnswer],
    scores: Mapping[UUID, SubmissionScore],
    *,
    signer: SnapshotSigner,
) -> MyResultOut:
    submission, assignment = record.submission, record.assignment
    result_items: list[MyResultItemOut] = []
    for item in items:
        score = scores.get(item.question_id)
        comment, key_points = _item_feedback(score)
        signed = await signer.sign(
            result_snapshot_for_student(item.snapshot), expires=PRESIGN_GET_TTL_SECONDS
        )
        result_items.append(
            MyResultItemOut(
                question_id=item.question_id,
                position=item.position,
                max_score=float(item.max_score),
                question=ResultQuestionOut.model_validate(signed),
                answer=await answer_out(store, answers.get(item.question_id)),
                score=float(score.score) if score is not None and score.score is not None else None,
                comment=comment,
                key_points=key_points,
            )
        )
    return MyResultOut(
        title=assignment.title,
        total_score=float(submission.total_score) if submission.total_score is not None else None,
        max_score=float(assignment.total_score),
        teacher_comment=submission.teacher_comment,
        items=result_items,
    )


__all__ = [
    "MAX_ANSWER_TEXT",
    "MAX_DRAFTS_PER_SAVE",
    "AnswerDraftIn",
    "AnswerImageOut",
    "AnswerOut",
    "ConfirmAnswerImageIn",
    "KeyPointOut",
    "MyAssignmentOut",
    "MyResultItemOut",
    "MyResultOut",
    "MySubmissionItemOut",
    "MySubmissionOut",
    "ResultQuestionOut",
    "SaveAnswersIn",
    "SaveAnswersOut",
    "StudentAssetOut",
    "StudentMaterialAssetOut",
    "StudentMaterialOut",
    "StudentOptionOut",
    "StudentQuestionOut",
    "SubmitResultOut",
    "answer_out",
    "my_assignment_out",
    "my_result_out",
    "my_submission_out",
    "student_question_out",
]
