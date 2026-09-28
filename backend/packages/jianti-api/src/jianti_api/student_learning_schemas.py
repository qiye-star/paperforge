"""学生端错题本与自主练习的请求 / 响应模型与组装函数（docs/plan/13 Task 8，§4.1「学生」后九行）。

与作答 / 结果（Task 5/7，``student_schemas.py``）分开放，是并行开发时避免同一个文件的合并冲突；
``StudentQuestionOut`` 在两边形状相同（§4.1 的定义：**不含** ``answer``/``analysis``/``answerStatus``
与答案图），合入时由控制者收成一份。

- 学生出题视图（``StudentQuestionOut``）由 ``strip_snapshot_for_student`` 白名单剥离后再签名，模型本身也没有
  答案字段——两层都挡住；
- 错题本与交卷后的视图（``StudentRevealedQuestionOut``）经 ``reveal_snapshot_for_student``，带答案、
  解析与答案图；
- 分数是 JSON number（``float(Decimal)``，同 ``teaching_schemas``）；题图 URL 已预签名，出参里没有对象 key。

``PracticeSessionOut.questions`` 的每一项带 ``questionId``/``position``（与作答视图
``MySubmissionOut.items`` 同一包法）：§4.1 写的是 ``StudentQuestionOut[]``，但那个模型里没有题 id，
学生交卷时没法对应——这是对契约字面的一处补足。

不 import 任何路由模块。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from decimal import Decimal
from typing import Annotated, Any, Self
from uuid import UUID

from pydantic import AfterValidator, ConfigDict, Field, StringConstraints, model_validator

from jianti_adapters.db.models.teaching import MistakeBook, PracticeSession
from jianti_adapters.teaching.practice_repository import PracticeOptions, PracticeOutcome
from jianti_adapters.teaching.question_snapshots import reveal_snapshot_for_student
from jianti_adapters.teaching.snapshots import sign_snapshot_assets, strip_snapshot_for_student
from jianti_api.schemas import CamelModel
from jianti_domains.enums import AssetRole, MistakeSource, PracticeMode, QuestionType
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS
from jianti_domains.taxonomy import EducationStage
from jianti_domains.teaching.practice import (
    PRACTICE_DEFAULT_QUESTIONS,
    PRACTICE_MAX_QUESTIONS,
    PRACTICE_MIN_QUESTIONS,
)

# ── 题目视图 ─────────────────────────────────────────────────────────────────


class StudentOptionOut(CamelModel):
    key: str
    content: str


class StudentAssetOut(CamelModel):
    #: 出题视图只有 ``question``/``option``；错题本 / 交卷后的视图还有 ``answer``（答案图）。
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
    title: str
    content: str | None
    assets: list[StudentMaterialAssetOut]


class StudentQuestionOut(CamelModel):
    """学生作答 / 练习视图（§4.1）：没有答案、解析、``answerStatus`` 与答案图。"""

    number: str
    type: QuestionType
    stem: str
    options: list[StudentOptionOut]
    assets: list[StudentAssetOut]
    material: StudentMaterialOut | None


class StudentRevealedQuestionOut(StudentQuestionOut):
    """学生已经可以看答案时的视图（错题本）：多出答案、解析与答案图。

    无标准答案的题 ``answer`` 为 ``null``、也不带答案图。
    """

    answer: str | None
    analysis: str | None


async def student_question(store: StoragePort, snapshot: dict[str, Any]) -> StudentQuestionOut:
    signed = await sign_snapshot_assets(
        store, strip_snapshot_for_student(snapshot), expires=PRESIGN_GET_TTL_SECONDS
    )
    return StudentQuestionOut.model_validate(signed)


async def revealed_question(store: StoragePort, snapshot: dict[str, Any]) -> StudentRevealedQuestionOut:
    signed = await sign_snapshot_assets(
        store, reveal_snapshot_for_student(snapshot), expires=PRESIGN_GET_TTL_SECONDS
    )
    return StudentRevealedQuestionOut.model_validate(signed)


# ── 错题本 ───────────────────────────────────────────────────────────────────


class MistakeListParams(CamelModel):
    include_mastered: bool = False


class MistakeOut(CamelModel):
    question_id: UUID
    question: StudentRevealedQuestionOut
    wrong_count: int
    first_wrong_at: datetime
    last_wrong_at: datetime
    mastered_at: datetime | None
    #: 最近一次答错来自作业还是练习。
    source: MistakeSource
    #: 这道题能不能进「错题重做」：只有仍在练习可见集合里（校本库、有答案、选择 / 填空、已入库）的才能。
    #: 来自教师私人题的错题只能在这里看（规格 §7.2）。
    practicable: bool


def mistake_out(row: MistakeBook, question: StudentRevealedQuestionOut, *, practicable: bool) -> MistakeOut:
    return MistakeOut(
        question_id=row.question_id,
        question=question,
        wrong_count=row.wrong_count,
        first_wrong_at=row.first_wrong_at,
        last_wrong_at=row.last_wrong_at,
        mastered_at=row.mastered_at,
        source=row.source,
        practicable=practicable,
    )


# ── 练习 ─────────────────────────────────────────────────────────────────────


class PracticeTagOut(CamelModel):
    name: str
    #: 带这个标签、且能进练习的题数。
    count: int


class PracticeOptionsOut(CamelModel):
    tags: list[PracticeTagOut]
    subjects: list[str]
    stages: list[EducationStage]
    #: 「错题重做」能出的题数（未掌握、且能进练习的错题）。
    mistake_count: int


def options_out(options: PracticeOptions | None) -> PracticeOptionsOut:
    if options is None:
        return PracticeOptionsOut(tags=[], subjects=[], stages=[], mistake_count=0)
    return PracticeOptionsOut(
        tags=[PracticeTagOut(name=name, count=count) for name, count in options.tags],
        subjects=options.subjects,
        stages=options.stages,
        mistake_count=options.mistake_count,
    )


def _dedupe_ids(values: list[UUID] | None) -> list[UUID] | None:
    return None if values is None else list(dict.fromkeys(values))


def _dedupe_tags(values: list[str] | None) -> list[str] | None:
    return None if values is None else list(dict.fromkeys(values))


PracticeTag = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]


class PracticeCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    mode: PracticeMode
    #: ``by_tag`` 必填（1~20 个，命中任一即可）；其余模式可选，作为额外筛选。
    tags: Annotated[
        list[PracticeTag] | None, Field(min_length=1, max_length=20), AfterValidator(_dedupe_tags)
    ] = None
    #: 学科严格等于（题目的节学科优先、回退文档学科）。
    subject: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20)] | None = (
        None
    )
    #: 学段：年级非空且属于该学段。
    stage: EducationStage | None = None
    #: 仅 ``by_mistake``（错题本「重做」）：1~30 道，只保留仍满足出题条件的；带它时不看 ``count``。
    question_ids: Annotated[
        list[UUID] | None, Field(min_length=1, max_length=PRACTICE_MAX_QUESTIONS), AfterValidator(_dedupe_ids)
    ] = None
    count: Annotated[int, Field(ge=PRACTICE_MIN_QUESTIONS, le=PRACTICE_MAX_QUESTIONS)] = (
        PRACTICE_DEFAULT_QUESTIONS
    )

    @model_validator(mode="after")
    def _mode_fields(self) -> Self:
        if self.mode is PracticeMode.BY_TAG and not self.tags:
            raise ValueError("按知识点练习要选至少一个标签")
        if self.question_ids is not None and self.mode is not PracticeMode.BY_MISTAKE:
            raise ValueError("questionIds 只用于错题重做")
        return self


ChoiceKey = Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, pattern=r"^[A-H]$")]


class PracticeAnswerIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    question_id: UUID
    choice_keys: Annotated[list[ChoiceKey], Field(max_length=8)] | None = None
    text: Annotated[str, Field(max_length=5000)] | None = None
    #: 规则判不出来的题（填空不匹配）看过标准答案后自判；规则已判定的题忽略它。
    self_judged_correct: bool | None = None


class PracticeSubmitIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    answers: Annotated[list[PracticeAnswerIn], Field(max_length=PRACTICE_MAX_QUESTIONS)]


class PracticeResultItemOut(CamelModel):
    question_id: UUID
    #: ``null`` = 规则判不出、还没自判。
    correct: bool | None
    #: 要看着 ``standardAnswer`` 自判，再交一次（只带 ``selfJudgedCorrect``）。
    needs_self_judge: bool
    standard_answer: str | None
    analysis: str | None


class PracticeResultOut(CamelModel):
    #: 做对的题数 / 总题数 × 100（两位小数）；还有待自判的题时为 ``null``。练习不计入成绩。
    score: float | None
    items: list[PracticeResultItemOut]


def _score(value: Any) -> float | None:
    return None if value is None else float(Decimal(str(value)))


def result_out(outcome: PracticeOutcome) -> PracticeResultOut:
    return PracticeResultOut(
        score=_score(outcome.score),
        items=[PracticeResultItemOut.model_validate(item) for item in outcome.items],
    )


class PracticeItemOut(CamelModel):
    question_id: UUID
    #: 0 起的出题顺序。
    position: int
    question: StudentQuestionOut


class PracticeSessionOut(CamelModel):
    id: UUID
    mode: PracticeMode
    started_at: datetime
    finished_at: datetime | None
    questions: list[PracticeItemOut]
    #: 交过卷（哪怕还有待自判的题）才有；出题时为 ``null``。
    results: PracticeResultOut | None


async def session_out(
    store: StoragePort, row: PracticeSession, snapshots: Sequence[tuple[UUID, dict[str, Any]]]
) -> PracticeSessionOut:
    questions = [
        PracticeItemOut(
            question_id=question_id, position=position, question=await student_question(store, snapshot)
        )
        for position, (question_id, snapshot) in enumerate(snapshots)
    ]
    results = (
        None
        if row.results is None
        else PracticeResultOut(
            score=_score(row.score),
            items=[PracticeResultItemOut.model_validate(item) for item in row.results],
        )
    )
    return PracticeSessionOut(
        id=row.id,
        mode=row.mode,
        started_at=row.started_at,
        finished_at=row.finished_at,
        questions=questions,
        results=results,
    )


class PracticeSummaryOut(CamelModel):
    id: UUID
    mode: PracticeMode
    started_at: datetime
    finished_at: datetime | None
    score: float | None
    question_count: int


def summary_out(row: PracticeSession) -> PracticeSummaryOut:
    return PracticeSummaryOut(
        id=row.id,
        mode=row.mode,
        started_at=row.started_at,
        finished_at=row.finished_at,
        score=_score(row.score),
        question_count=len(row.question_ids or ()),
    )
