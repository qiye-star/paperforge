"""提交状态机（docs/plan/13 R1/R3/R13，签名照 §4.3 抄）。

规格的 7 态：``assigned → in_progress → submitted → ai_grading → ai_graded → reviewed →
published``。``submitted`` 只在提交事务内短暂存在（同一事务里判完客观题立刻转
``ai_grading``/``ai_graded``），本模块不需要为它单独建一条转移函数。零 IO。
"""

from __future__ import annotations

from datetime import datetime
from typing import Final, Literal

from jianti_core.errors import (
    AssignmentClosedError,
    AssignmentPastDueError,
    ResourceNotWritableError,
    ValidationError,
)
from jianti_domains.enums import AnswerMode, AssignmentStatus, SubmissionStatus

#: 学生可写入草稿 / 上传照片的状态（R13）。
STUDENT_WRITABLE: Final = frozenset({SubmissionStatus.ASSIGNED, SubmissionStatus.IN_PROGRESS})

#: ``recompute_review_status`` 只在提交处于这两态之一时才重算（R3：``ai_grading`` 期间教师可以
#: 先给已出结果的题打分，但状态不动，批改收尾时才重算；``published`` 更是不受影响）。
REVIEW_RECOMPUTABLE: Final = frozenset({SubmissionStatus.AI_GRADED, SubmissionStatus.REVIEWED})


def status_after_submit(*, needs_ai: bool) -> SubmissionStatus:
    """R1：提交事务内判完客观题——有要自动给分的题 → ``ai_grading``，没有 → ``ai_graded``。"""
    return SubmissionStatus.AI_GRADING if needs_ai else SubmissionStatus.AI_GRADED


def recompute_review_status(current: SubmissionStatus, *, all_confirmed: bool) -> SubmissionStatus:
    """R3：``ai_graded``/``reviewed`` 之间按「每题都 confirmed」重算，其余状态原样返回。"""
    if current not in REVIEW_RECOMPUTABLE:
        return current
    return SubmissionStatus.REVIEWED if all_confirmed else SubmissionStatus.AI_GRADED


def student_view_status(
    status: SubmissionStatus,
) -> Literal["assigned", "in_progress", "grading", "published"]:
    """R1：学生侧把 7 态折叠成 4 个；``submitted``/``ai_grading``/``ai_graded``/``reviewed``

    都折叠成「批改中」。
    """
    if status is SubmissionStatus.ASSIGNED:
        return "assigned"
    if status is SubmissionStatus.IN_PROGRESS:
        return "in_progress"
    if status is SubmissionStatus.PUBLISHED:
        return "published"
    return "grading"


def ensure_student_can_write(
    *,
    status: SubmissionStatus,
    assignment_status: AssignmentStatus,
    due_at: datetime | None,
    now: datetime,
) -> None:
    """R13。顺序：关闭 → ``AssignmentClosedError``；过期 → ``AssignmentPastDueError``；
    状态不可写 → ``ResourceNotWritableError``（关闭且过期时只报关闭，关闭优先级最高）。
    """
    if assignment_status is AssignmentStatus.CLOSED:
        raise AssignmentClosedError()
    if due_at is not None and now > due_at:
        raise AssignmentPastDueError()
    if status not in STUDENT_WRITABLE:
        raise ResourceNotWritableError()


def ensure_teacher_can_score(*, assignment_status: AssignmentStatus) -> None:
    """R13：作业关闭后教师改分 / 采纳 / 驳回 / 写评语一律 409。"""
    if assignment_status is AssignmentStatus.CLOSED:
        raise AssignmentClosedError()


def ensure_answer_allowed(*, mode: AnswerMode, has_structured: bool, has_images: bool) -> None:
    """R22：``online`` 不收照片，``photo`` 不收点选 / 文字，``both`` 都收；否则 ``ValidationError``。"""
    if mode is AnswerMode.ONLINE and has_images:
        raise ValidationError(reason="images_not_allowed_for_online")
    if mode is AnswerMode.PHOTO and has_structured:
        raise ValidationError(reason="structured_answer_not_allowed_for_photo")
