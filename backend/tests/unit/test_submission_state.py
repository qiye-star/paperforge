"""``jianti_domains.teaching.submission_state``（docs/plan/13 Task 2 Step 1）。"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from jianti_core.errors import (
    AssignmentClosedError,
    AssignmentPastDueError,
    ResourceNotWritableError,
    ValidationError,
)
from jianti_domains.enums import AnswerMode, AssignmentStatus, SubmissionStatus
from jianti_domains.teaching.submission_state import (
    ensure_answer_allowed,
    ensure_student_can_write,
    ensure_teacher_can_score,
    recompute_review_status,
    status_after_submit,
    student_view_status,
)

NOW = datetime(2026, 9, 28, 12, 0, tzinfo=UTC)


# ── status_after_submit ─────────────────────────────────────────────────


def test_status_after_submit_with_ai_needed() -> None:
    assert status_after_submit(needs_ai=True) is SubmissionStatus.AI_GRADING


def test_status_after_submit_without_ai_needed() -> None:
    assert status_after_submit(needs_ai=False) is SubmissionStatus.AI_GRADED


# ── recompute_review_status ─────────────────────────────────────────────


def test_recompute_review_status_ai_grading_is_untouched() -> None:
    """批改进行中：教师先给已出结果的题打分也不改状态，批改收尾时才重算。"""
    assert (
        recompute_review_status(SubmissionStatus.AI_GRADING, all_confirmed=True)
        is SubmissionStatus.AI_GRADING
    )
    assert (
        recompute_review_status(SubmissionStatus.AI_GRADING, all_confirmed=False)
        is SubmissionStatus.AI_GRADING
    )


def test_recompute_review_status_ai_graded_all_confirmed_becomes_reviewed() -> None:
    assert (
        recompute_review_status(SubmissionStatus.AI_GRADED, all_confirmed=True)
        is SubmissionStatus.REVIEWED
    )


def test_recompute_review_status_reviewed_with_unconfirmed_falls_back() -> None:
    assert (
        recompute_review_status(SubmissionStatus.REVIEWED, all_confirmed=False)
        is SubmissionStatus.AI_GRADED
    )


def test_recompute_review_status_published_is_untouched() -> None:
    assert (
        recompute_review_status(SubmissionStatus.PUBLISHED, all_confirmed=False)
        is SubmissionStatus.PUBLISHED
    )
    assert (
        recompute_review_status(SubmissionStatus.PUBLISHED, all_confirmed=True)
        is SubmissionStatus.PUBLISHED
    )


# ── student_view_status：7 → 4 全表 ──────────────────────────────────────


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        (SubmissionStatus.ASSIGNED, "assigned"),
        (SubmissionStatus.IN_PROGRESS, "in_progress"),
        (SubmissionStatus.SUBMITTED, "grading"),
        (SubmissionStatus.AI_GRADING, "grading"),
        (SubmissionStatus.AI_GRADED, "grading"),
        (SubmissionStatus.REVIEWED, "grading"),
        (SubmissionStatus.PUBLISHED, "published"),
    ],
)
def test_student_view_status_full_mapping(status: SubmissionStatus, expected: str) -> None:
    assert student_view_status(status) == expected


# ── ensure_student_can_write：三种异常与先后顺序 ──────────────────────────


def test_ensure_student_can_write_passes_when_writable_and_open() -> None:
    ensure_student_can_write(
        status=SubmissionStatus.IN_PROGRESS,
        assignment_status=AssignmentStatus.ACTIVE,
        due_at=NOW + timedelta(days=1),
        now=NOW,
    )


def test_ensure_student_can_write_closed_raises_assignment_closed() -> None:
    with pytest.raises(AssignmentClosedError):
        ensure_student_can_write(
            status=SubmissionStatus.IN_PROGRESS,
            assignment_status=AssignmentStatus.CLOSED,
            due_at=NOW + timedelta(days=1),
            now=NOW,
        )


def test_ensure_student_can_write_past_due_raises_assignment_past_due() -> None:
    with pytest.raises(AssignmentPastDueError):
        ensure_student_can_write(
            status=SubmissionStatus.IN_PROGRESS,
            assignment_status=AssignmentStatus.ACTIVE,
            due_at=NOW - timedelta(minutes=1),
            now=NOW,
        )


def test_ensure_student_can_write_wrong_status_raises_resource_not_writable() -> None:
    with pytest.raises(ResourceNotWritableError):
        ensure_student_can_write(
            status=SubmissionStatus.SUBMITTED,
            assignment_status=AssignmentStatus.ACTIVE,
            due_at=None,
            now=NOW,
        )


def test_ensure_student_can_write_closed_and_past_due_reports_closed_first() -> None:
    """关闭且过期：只报 assignment_closed，关闭优先级最高（顺序钉死）。"""
    with pytest.raises(AssignmentClosedError):
        ensure_student_can_write(
            status=SubmissionStatus.IN_PROGRESS,
            assignment_status=AssignmentStatus.CLOSED,
            due_at=NOW - timedelta(minutes=1),
            now=NOW,
        )


def test_ensure_student_can_write_no_due_at_never_past_due() -> None:
    ensure_student_can_write(
        status=SubmissionStatus.ASSIGNED,
        assignment_status=AssignmentStatus.ACTIVE,
        due_at=None,
        now=NOW,
    )


# ── ensure_teacher_can_score ─────────────────────────────────────────────


def test_ensure_teacher_can_score_passes_when_active() -> None:
    ensure_teacher_can_score(assignment_status=AssignmentStatus.ACTIVE)


def test_ensure_teacher_can_score_passes_when_draft() -> None:
    ensure_teacher_can_score(assignment_status=AssignmentStatus.DRAFT)


def test_ensure_teacher_can_score_closed_raises() -> None:
    with pytest.raises(AssignmentClosedError):
        ensure_teacher_can_score(assignment_status=AssignmentStatus.CLOSED)


# ── ensure_answer_allowed：六种组合 ──────────────────────────────────────


@pytest.mark.parametrize(
    ("mode", "has_structured", "has_images"),
    [
        (AnswerMode.ONLINE, True, False),
        (AnswerMode.ONLINE, False, False),
        (AnswerMode.PHOTO, False, True),
        (AnswerMode.PHOTO, False, False),
        (AnswerMode.BOTH, True, False),
        (AnswerMode.BOTH, False, True),
        (AnswerMode.BOTH, True, True),
    ],
)
def test_ensure_answer_allowed_accepts(mode: AnswerMode, has_structured: bool, has_images: bool) -> None:
    ensure_answer_allowed(mode=mode, has_structured=has_structured, has_images=has_images)


def test_ensure_answer_allowed_online_rejects_images() -> None:
    with pytest.raises(ValidationError):
        ensure_answer_allowed(mode=AnswerMode.ONLINE, has_structured=False, has_images=True)


def test_ensure_answer_allowed_photo_rejects_structured() -> None:
    with pytest.raises(ValidationError):
        ensure_answer_allowed(mode=AnswerMode.PHOTO, has_structured=True, has_images=False)
