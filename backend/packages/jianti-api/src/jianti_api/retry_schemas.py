"""交后重练的出入参（docs/plan/13c §4.2）。学生端记录页 + 教师端三个只读视图 + 老师的重练设置。"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from jianti_adapters.db.models.teaching import Assignment, PracticeSession
from jianti_adapters.teaching import retry_repository as repo
from jianti_adapters.teaching.snapshots import SnapshotSigner
from jianti_api.schemas import CamelModel
from jianti_api.student_learning_schemas import (
    PracticeAnswerOut,
    StudentRevealedQuestionOut,
    revealed_question,
)
from jianti_domains.enums import RetryQuestionMode, RetryReveal
from jianti_domains.teaching.retry import UnlockState, retry_score


class RetrySettingsIn(CamelModel):
    enabled: bool
    reveal: RetryReveal
    question_mode: RetryQuestionMode


class RetrySettingsOut(CamelModel):
    enabled: bool
    reveal: RetryReveal
    question_mode: RetryQuestionMode


def settings_out(assignment: Assignment) -> RetrySettingsOut:
    return RetrySettingsOut(
        enabled=assignment.retry_enabled,
        reveal=assignment.retry_reveal,
        question_mode=assignment.retry_question_mode,
    )


class RetryScoreOut(CamelModel):
    correct: int
    total: int


# ── 学生端 ───────────────────────────────────────────────────────────────────


class RetryAttemptOut(CamelModel):
    id: UUID
    started_at: datetime
    #: 没交完的那次为 ``null``。
    finished_at: datetime | None
    score: RetryScoreOut


class RetryOverviewOut(CamelModel):
    settings: RetrySettingsOut
    unlocked: bool
    reason: Literal["disabled", "not_submitted", "not_revealed"] | None
    #: 预计公布时刻（只有按截止时间公布的作业给得出），可空。
    reveal_at: datetime | None
    #: 最近的在前，至多 50 次。
    attempts: list[RetryAttemptOut]


def overview_out(
    assignment: Assignment, state: UnlockState, rows: Sequence[PracticeSession]
) -> RetryOverviewOut:
    attempts = []
    for row in rows:
        summary = repo.summarize(row)
        attempts.append(
            RetryAttemptOut(
                id=summary.id,
                started_at=summary.started_at,
                finished_at=summary.finished_at,
                score=RetryScoreOut(correct=summary.correct, total=summary.total),
            )
        )
    return RetryOverviewOut(
        settings=settings_out(assignment),
        unlocked=state.unlocked,
        reason=state.reason,
        reveal_at=state.reveal_at,
        attempts=attempts,
    )


# ── 教师端 ───────────────────────────────────────────────────────────────────


class RetryStudentRowOut(CamelModel):
    student_id: UUID
    name: str
    class_id: UUID
    attempts: int
    last_at: datetime | None
    latest: RetryScoreOut | None
    best: RetryScoreOut | None


def student_row_out(row: repo.StudentRetryRow) -> RetryStudentRowOut:
    def score(value: tuple[int, int] | None) -> RetryScoreOut | None:
        return None if value is None else RetryScoreOut(correct=value[0], total=value[1])

    return RetryStudentRowOut(
        student_id=row.student_id,
        name=row.name,
        class_id=row.class_id,
        attempts=row.attempts,
        last_at=row.last_at,
        latest=score(row.latest),
        best=score(row.best),
    )


class RetryQuestionStatOut(CamelModel):
    position: int
    question_id: UUID
    attempted: int
    correct: int
    #: 换题模式下这道题有多少次被换成了别的题。
    swapped: int


def question_stat_out(stat: repo.QuestionRetryStat) -> RetryQuestionStatOut:
    return RetryQuestionStatOut(
        position=stat.position,
        question_id=stat.question_id,
        attempted=stat.attempted,
        correct=stat.correct,
        swapped=stat.swapped,
    )


class RetryAttemptQuestionOut(CamelModel):
    position: int
    #: ``original`` = 作业里的原题；``swapped`` = 换成了别的题。
    origin: Literal["original", "swapped"]
    original_question_id: UUID
    #: 含标准答案与解析（教师端不受公布策略限制）。
    question: StudentRevealedQuestionOut
    answer: PracticeAnswerOut | None
    #: ``null`` = 没作答或还没自判。
    correct: bool | None


class RetryAttemptDetailOut(CamelModel):
    id: UUID
    started_at: datetime
    finished_at: datetime | None
    score: RetryScoreOut
    questions: list[RetryAttemptQuestionOut]


class RetryStudentDetailOut(CamelModel):
    student_id: UUID
    name: str
    attempts: list[RetryAttemptDetailOut]


async def attempt_detail_out(
    signer: SnapshotSigner, row: PracticeSession, snapshots: Sequence[tuple[UUID, dict[str, Any]]]
) -> RetryAttemptDetailOut:
    meta = {str(item["questionId"]): item for item in (row.filters_json or {}).get("items", ())}
    answers = {str(item["questionId"]): item for item in row.answers or ()}
    results = {str(item["questionId"]): item for item in row.results or ()}
    questions: list[RetryAttemptQuestionOut] = []
    for question_id, snapshot in snapshots:
        key = str(question_id)
        info = meta.get(key, {})
        stored = answers.get(key)
        questions.append(
            RetryAttemptQuestionOut(
                position=int(info.get("position", len(questions))),
                origin="swapped" if info.get("origin") == "swapped" else "original",
                original_question_id=UUID(str(info.get("originalQuestionId", key))),
                question=await revealed_question(signer, snapshot),
                answer=None
                if stored is None
                else PracticeAnswerOut(
                    question_id=question_id,
                    choice_keys=stored.get("choiceKeys"),
                    text=stored.get("text"),
                    self_judged_correct=stored.get("selfJudgedCorrect"),
                ),
                correct=(results.get(key) or {}).get("correct"),
            )
        )
    correct, total = retry_score(row.results or ())
    if row.results is None:
        total = len(snapshots)
    return RetryAttemptDetailOut(
        id=row.id,
        started_at=row.started_at,
        finished_at=row.finished_at,
        score=RetryScoreOut(correct=correct, total=total),
        questions=questions,
    )
