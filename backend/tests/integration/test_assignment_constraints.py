"""迁移 0017（docs/plan/13 §4.2）：作业闭环在真实 PostgreSQL 上才能验证的约束。

``tests/api`` 的内存 SQLite 不开外键、部分唯一索引会退化——一名学生一份提交（R16）、一个账号只关联一个
学生档案（R17）、批改运行的租约 CHECK（R7）、评分行的可空分与置信度范围（R2）、错题本 / 练习的枚举 CHECK、
批改并发范围、试卷被作业引用时 RESTRICT，都只在这里生效。违例用 ``assert_violates`` 在 SAVEPOINT 里
触发并回滚；索引存在性在 ``catalog_conn`` 上查 pg_catalog（DDL 事实，与测试事务无关）。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from sqlalchemy import delete, func, insert, select, text, update

from jianti_adapters.db.models import (
    Assignment,
    AssignmentItem,
    ClassStudent,
    GradingRun,
    MistakeBook,
    Paper,
    PracticeSession,
    QuestionTag,
    Student,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
    Tag,
    TeachingClass,
    Tenant,
)
from jianti_adapters.teaching import assignments_repository
from jianti_adapters.teaching.snapshots import build_assignment_items
from jianti_core.errors import AssignmentCodeExhaustedError
from jianti_core.time import now
from jianti_domains.enums import AnswerMode
from tests.integration._helpers import assert_violates, relation_exists
from tests.integration._seed import SeedFactory


async def _assignment(seed: SeedFactory, tenant: Tenant) -> Assignment:
    paper = await seed.paper(tenant, title="作业卷")
    assignment = Assignment(
        tenant_id=tenant.id, paper_id=paper.id, title="作业", assignment_code=f"C{uuid4().hex[:7].upper()}"
    )
    seed.session.add(assignment)
    await seed.session.flush()
    return assignment


async def _class(seed: SeedFactory, tenant: Tenant, name: str = "一班") -> TeachingClass:
    klass = TeachingClass(tenant_id=tenant.id, name=name, grade="七年级", school_year="2026")
    seed.session.add(klass)
    await seed.session.flush()
    return klass


async def _student(
    seed: SeedFactory, tenant: Tenant, no: str = "S001", user_id: UUID | None = None
) -> Student:
    student = Student(tenant_id=tenant.id, student_no=no, name=f"学生{no}", user_id=user_id)
    seed.session.add(student)
    await seed.session.flush()
    return student


async def _submission(seed: SeedFactory) -> tuple[Tenant, Submission]:
    tenant = await seed.tenant(kind="school")
    assignment = await _assignment(seed, tenant)
    klass = await _class(seed, tenant)
    student = await _student(seed, tenant)
    submission = Submission(
        tenant_id=tenant.id, assignment_id=assignment.id, class_id=klass.id, student_id=student.id
    )
    seed.session.add(submission)
    await seed.session.flush()
    return tenant, submission


# ── submissions：一名学生一份提交（R16）、7 态 CHECK（R1）───────────────


async def test_second_submission_for_same_assignment_and_student_violates_unique(seed: SeedFactory) -> None:
    """学生同时在两个被布置的班里：第二个班下再建一条 → 唯一约束兜住（应用层只建第一个班的那条）。"""
    tenant, first = await _submission(seed)
    other_class = await _class(seed, tenant, name="二班")

    await assert_violates(
        seed.session,
        insert(Submission).values(
            tenant_id=tenant.id,
            assignment_id=first.assignment_id,
            class_id=other_class.id,
            student_id=first.student_id,
            status="assigned",
            teacher_comment="",
            updated_at=now(),
        ),
        constraint="uq_submissions_assignment_id_student_id",
    )


async def test_submission_status_accepts_new_states_and_rejects_legacy_graded(seed: SeedFactory) -> None:
    _, submission = await _submission(seed)
    for status in ("in_progress", "ai_grading", "ai_graded", "reviewed", "published"):
        await seed.session.execute(
            update(Submission).where(Submission.id == submission.id).values(status=status)
        )

    # 裸 SQL：ORM 的 Enum 列在 Python 侧就会拒绝未知取值（validate_strings），到不了数据库的 CHECK。
    await assert_violates(
        seed.session,
        text("UPDATE submissions SET status = 'graded' WHERE id = :id").bindparams(id=submission.id),
        constraint="ck_submissions_submissions_status",
    )


# ── students：一个账号只关联一个学生档案（R17）────────────────────────


async def test_two_students_with_same_user_in_one_tenant_violate_partial_unique(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    user = await seed.user()
    await _student(seed, tenant, "S001", user_id=user.id)

    await assert_violates(
        seed.session,
        insert(Student).values(
            id=uuid4(),
            tenant_id=tenant.id,
            student_no="S002",
            name="学生二",
            user_id=user.id,
            created_at=now(),
            updated_at=now(),
        ),
        constraint="uq_students_tenant_id_user_id",
    )


async def test_many_unlinked_students_are_allowed(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    for no in ("S001", "S002", "S003"):
        await _student(seed, tenant, no)

    count = (
        await seed.session.execute(
            select(Student.id).where(Student.tenant_id == tenant.id, Student.user_id.is_(None))
        )
    ).all()
    assert len(count) == 3


# ── grading_runs：租约 CHECK、幂等键必填（R7）──────────────────────────


async def test_running_grading_run_without_lease_violates_check(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)

    await assert_violates(
        seed.session,
        insert(GradingRun).values(
            tenant_id=tenant.id,
            submission_id=submission.id,
            status="running",
            idempotency_key=f"{submission.id}:grade-v1",
            lease_owner=None,
            lease_expires_at=None,
        ),
        constraint="ck_grading_runs_running_has_lease",
    )


async def test_grading_run_defaults_attempt_zero_and_timestamps(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)
    run = GradingRun(
        tenant_id=tenant.id,
        submission_id=submission.id,
        status="queued",
        idempotency_key=f"{submission.id}:grade-v1",
    )
    seed.session.add(run)
    await seed.session.flush()

    assert run.attempt == 0
    assert run.queued_at is not None
    assert run.updated_at is not None
    assert run.provider is None
    assert run.model is None


async def test_grading_run_lease_partial_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_grading_runs_lease_expires_at_running")


# ── submission_scores：分可空、置信度 [0, 1]（R2）──────────────────────


async def test_submission_score_may_be_null(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)
    document = await seed.document(tenant.id, status="complete")
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved")

    row = SubmissionScore(
        tenant_id=tenant.id,
        submission_id=submission.id,
        question_id=question.id,
        score=None,
        graded_by="ai",
        ai_score=None,
        ai_comment="无标准答案，请教师打分",
        ai_key_points=[{"point": "列出方程", "earned": True}],
        ai_confidence=Decimal("0.650"),
    )
    seed.session.add(row)
    await seed.session.flush()

    stored = (
        await seed.session.execute(
            select(SubmissionScore.score, SubmissionScore.confirmed_at, SubmissionScore.ai_confidence).where(
                SubmissionScore.submission_id == submission.id
            )
        )
    ).one()
    assert stored.score is None
    assert stored.confirmed_at is None
    assert stored.ai_confidence == Decimal("0.650")


async def test_ai_confidence_above_one_violates_check(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)
    document = await seed.document(tenant.id, status="complete")
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved")

    await assert_violates(
        seed.session,
        insert(SubmissionScore).values(
            tenant_id=tenant.id,
            submission_id=submission.id,
            question_id=question.id,
            graded_by="ai",
            comment="",
            ai_confidence=Decimal("1.2"),
            updated_at=now(),
        ),
        constraint="ck_submission_scores_ai_confidence_range",
    )


async def test_submission_answer_records_answered_at(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)
    document = await seed.document(tenant.id, status="complete")
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved")

    answer = SubmissionAnswer(
        tenant_id=tenant.id, submission_id=submission.id, question_id=question.id, choice_keys=["A"]
    )
    seed.session.add(answer)
    await seed.session.flush()
    assert answer.answered_at is not None


# ── tenant_settings：批改并发 1..100（R6）──────────────────────────────


async def test_grading_concurrency_out_of_range_violates_check(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    await assert_violates(
        seed.session,
        text(
            "INSERT INTO tenant_settings (tenant_id, teacher_mode, extraction_concurrency, "
            "extraction_paused, "
            "extraction_failure_streak, preferred_grades, updated_at, grading_concurrency, grading_paused, "
            "grading_failure_streak) VALUES (:t, 'personal', 2, false, 0, '[]', now(), 0, false, 0)"
        ).bindparams(t=tenant.id),
        constraint="ck_tenant_settings_grading_concurrency_range",
    )


async def test_tenant_settings_grading_defaults(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    settings_row = await seed.tenant_settings(tenant)
    assert settings_row.grading_concurrency == 4
    assert settings_row.grading_paused is False
    assert settings_row.grading_failure_streak == 0
    assert settings_row.grading_pause_reason is None
    assert settings_row.grading_paused_at is None


# ── mistake_book / practice_sessions：规格 §1.4 的列 + 枚举 CHECK（R15）─────


async def test_mistake_book_rejects_unknown_source(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)
    document = await seed.document(tenant.id, status="complete")
    section = await seed.section(document)
    question = await seed.question(document, section, "1", status="approved")
    moment = now()
    ok = MistakeBook(
        tenant_id=tenant.id,
        student_id=submission.student_id,
        question_id=question.id,
        source="assignment",
        source_id=submission.id,
        first_wrong_at=moment,
        last_wrong_at=moment,
    )
    seed.session.add(ok)
    await seed.session.flush()
    assert ok.wrong_count == 1
    assert ok.correct_streak == 0
    assert ok.mastered_at is None

    other_question = await seed.question(document, section, "2", status="approved")
    await assert_violates(
        seed.session,
        text(
            "INSERT INTO mistake_book (tenant_id, student_id, question_id, source, source_id, "
            "first_wrong_at, "
            "last_wrong_at, wrong_count, correct_streak, created_at, updated_at) "
            "VALUES (:t, :s, :q, 'homework', :src, now(), now(), 1, 0, now(), now())"
        ).bindparams(t=tenant.id, s=submission.student_id, q=other_question.id, src=submission.id),
        constraint="ck_mistake_book_mistake_book_source",
    )


async def test_practice_session_rejects_unknown_mode(seed: SeedFactory) -> None:
    tenant, submission = await _submission(seed)
    session_row = PracticeSession(
        tenant_id=tenant.id, student_id=submission.student_id, mode="by_tag", filters_json={"tags": ["函数"]}
    )
    seed.session.add(session_row)
    await seed.session.flush()
    assert session_row.started_at is not None
    assert session_row.finished_at is None

    await assert_violates(
        seed.session,
        text(
            "INSERT INTO practice_sessions (id, tenant_id, student_id, mode, question_ids, started_at) "
            "VALUES (:id, :t, :s, 'exam', '[]', now())"
        ).bindparams(id=uuid4(), t=tenant.id, s=submission.student_id),
        constraint="ck_practice_sessions_practice_sessions_mode",
    )


async def test_mistake_book_listing_index_exists(catalog_conn) -> None:
    assert await relation_exists(catalog_conn, "ix_mistake_book_student_id_mastered_at_last_wrong_at")


# ── assignments：被作业引用的试卷删不掉 ─────────────────────────────────


async def test_deleting_paper_referenced_by_assignment_raises_restrict(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    assignment = await _assignment(seed, tenant)
    assert assignment.partial_credit_multiple is False

    await assert_violates(
        seed.session,
        delete(Paper).where(Paper.id == assignment.paper_id),
        constraint="fk_assignments_paper_id_papers",
    )


# ── 布置作业（docs/plan/13 Task 4）：作业码 SAVEPOINT 重试、一名学生一份提交，在真实 PostgreSQL 上 ──
#
# SQLite 撞唯一约束不会中止事务，api 测试证明不了「SAVEPOINT 让事务撞约束之后仍可继续」——PostgreSQL 撞约束
# 会把整个事务置为 aborted，没有 SAVEPOINT 的话下一条语句就是 ``InFailedSQLTransactionError``。


async def _assignable_paper(seed: SeedFactory, tenant: Tenant) -> Paper:
    document = await seed.document(tenant.id, status="complete")
    section = await seed.section(document)
    first = await seed.question(document, section, "1", status="approved")
    second = await seed.question(document, section, "2", status="approved", type="answer", score=0)
    tag = Tag(tenant_id=tenant.id, name="一元一次方程")
    seed.session.add(tag)
    await seed.session.flush()
    seed.session.add(QuestionTag(tenant_id=tenant.id, question_id=first.id, tag_id=tag.id))
    paper = await seed.paper(tenant, title="布置用卷")
    await seed.paper_item(paper, first, position=0, score=Decimal(3))
    await seed.paper_item(paper, second, position=1, score=Decimal(0))
    return paper


async def _create(seed: SeedFactory, tenant: Tenant, paper: Paper, class_ids: list[UUID]) -> UUID:
    items = await build_assignment_items(seed.session, tenant_id=tenant.id, paper_id=paper.id)
    return await assignments_repository.create_assignment(
        seed.session,
        tenant_id=tenant.id,
        created_by=None,
        paper_id=paper.id,
        title="第一次作业",
        class_ids=class_ids,
        due_at=None,
        answer_mode=AnswerMode.BOTH,
        partial_credit_multiple=False,
        items=items,
        now=now(),
    )


async def test_create_assignment_retries_code_collision_inside_savepoint(
    seed: SeedFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = await seed.tenant(kind="school")
    paper = await _assignable_paper(seed, tenant)
    klass = await _class(seed, tenant)
    taken = await _assignment(seed, tenant)
    codes = iter([taken.assignment_code, taken.assignment_code, "FRESH234"])
    monkeypatch.setattr(assignments_repository, "generate_assignment_code", lambda: next(codes))

    assignment_id = await _create(seed, tenant, paper, [klass.id])

    # 事务没有被撞约束中止：后续语句照常执行，新作业用的是第三个码。
    stored = (
        await seed.session.execute(select(Assignment).where(Assignment.id == assignment_id))
    ).scalar_one()
    assert stored.assignment_code == "FRESH234"
    assert Decimal(stored.total_score) == Decimal(4)  # 3 + 0 分题按 1 分
    snapshots = (
        await seed.session.execute(
            select(AssignmentItem.snapshot, AssignmentItem.max_score)
            .where(AssignmentItem.assignment_id == assignment_id)
            .order_by(AssignmentItem.position)
        )
    ).all()
    assert [row.snapshot["number"] for row in snapshots] == ["1", "2"]
    assert snapshots[0].snapshot["tags"] == ["一元一次方程"]
    assert [row.max_score for row in snapshots] == [Decimal(3), Decimal(1)]


async def test_create_assignment_gives_up_after_ten_collisions_and_leaves_no_rows(
    seed: SeedFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = await seed.tenant(kind="school")
    paper = await _assignable_paper(seed, tenant)
    klass = await _class(seed, tenant)
    taken = await _assignment(seed, tenant)
    calls: list[str] = []

    def _taken() -> str:
        calls.append(taken.assignment_code)
        return taken.assignment_code

    monkeypatch.setattr(assignments_repository, "generate_assignment_code", _taken)
    with pytest.raises(AssignmentCodeExhaustedError):
        await _create(seed, tenant, paper, [klass.id])

    assert len(calls) == 10
    # 事务仍然可用，布置用卷上没有留下任何作业行。
    count = (
        await seed.session.execute(
            select(func.count()).select_from(Assignment).where(Assignment.paper_id == paper.id)
        )
    ).scalar_one()
    assert count == 0


async def test_create_assignment_puts_shared_student_under_first_class_only(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    paper = await _assignable_paper(seed, tenant)
    first_class = await _class(seed, tenant, name="一班")
    second_class = await _class(seed, tenant, name="二班")
    shared = await _student(seed, tenant, "S001")
    only_first = await _student(seed, tenant, "S002")
    only_second = await _student(seed, tenant, "S003")
    seed.session.add_all(
        [
            ClassStudent(tenant_id=tenant.id, class_id=first_class.id, student_id=shared.id),
            ClassStudent(tenant_id=tenant.id, class_id=second_class.id, student_id=shared.id),
            ClassStudent(tenant_id=tenant.id, class_id=first_class.id, student_id=only_first.id),
            ClassStudent(tenant_id=tenant.id, class_id=second_class.id, student_id=only_second.id),
        ]
    )
    await seed.session.flush()

    assignment_id = await _create(seed, tenant, paper, [second_class.id, first_class.id])

    rows = dict(
        (
            await seed.session.execute(
                select(Submission.student_id, Submission.class_id).where(
                    Submission.assignment_id == assignment_id
                )
            )
        ).all()
    )
    assert rows == {
        shared.id: second_class.id,  # classIds[0]
        only_first.id: first_class.id,
        only_second.id: second_class.id,
    }
