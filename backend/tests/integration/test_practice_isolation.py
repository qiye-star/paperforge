"""自主练习的隔离在真实 PostgreSQL 上（docs/plan/13 Task 8，R14/R15）。

``tests/api`` 的内存 SQLite 验过端点形状；这里钉住只有 PostgreSQL 才能证明的部分：``ORDER BY random()``、
合并组卡片谓词的 ``EXISTS``、JSONB 的作答 / 结果列、错题本对 ``questions`` / ``students`` 的真实外键。

种子：本租户练习可见的 4 道（单选 / 多选 / 填空 + 合并组主版本单选），外加每个条件各违反一次的题——
私人题、无答案题、解答题、待审核题、文档未入库的题、合并组非主版本、另一租户的校本题；全部打同一个标签。
"""

from __future__ import annotations

from decimal import Decimal
from typing import NamedTuple
from uuid import UUID, uuid4

from sqlalchemy import func, select

from jianti_adapters.db.models import (
    Assignment,
    AssignmentItem,
    MistakeBook,
    PracticeSession,
    Question,
    Student,
    Submission,
    SubmissionScore,
    TeachingClass,
    Tenant,
)
from jianti_adapters.db.models.bank import QuestionMergeGroup, QuestionTag, Tag
from jianti_adapters.teaching import practice_repository as repo
from jianti_adapters.teaching.mistakes_repository import apply_mistake_outcomes
from jianti_core.time import now
from jianti_domains.enums import MistakeSource, PracticeMode, SubmissionStatus
from tests.integration._seed import SeedFactory


class Pool(NamedTuple):
    tenant: Tenant
    student: Student
    teacher_id: UUID
    valid: frozenset[UUID]
    invalid: frozenset[UUID]
    single: Question
    fill: Question
    private: Question
    missing: Question


async def _pool(seed: SeedFactory) -> Pool:
    tenant = await seed.tenant(kind="school")
    other = await seed.tenant(kind="school")
    teacher = await seed.user()
    student_user = await seed.user()
    student = Student(tenant_id=tenant.id, student_no="S1", name="学生", user_id=student_user.id)
    seed.session.add(student)

    math = await seed.document(
        tenant.id, status="complete", subject="数学", grade="七年级", created_by=teacher.id
    )
    unfinished = await seed.document(tenant.id, status="reviewing", subject="数学", grade="七年级")
    foreign = await seed.document(other.id, status="complete", subject="数学", grade="七年级")
    sections = {doc.id: await seed.section(doc) for doc in (math, unfinished, foreign)}

    async def q(doc_id: UUID, number: str, **overrides: object) -> Question:
        doc = {math.id: math, unfinished.id: unfinished, foreign.id: foreign}[doc_id]
        values: dict[str, object] = {"status": "approved", "visibility": "school"}
        values.update(overrides)
        return await seed.question(doc, sections[doc_id], number, **values)

    single = await q(math.id, "1", type="single", answer="A")
    multiple = await q(math.id, "2", type="multiple", answer="A,C")
    fill = await q(math.id, "3", type="fill", answer="3")
    main = await q(math.id, "4", type="single", answer="B")
    member = await q(math.id, "5", type="single", answer="B")
    private = await q(math.id, "6", type="single", answer="A", visibility="private")
    missing = await q(math.id, "7", type="single", answer="", answer_status="missing")
    blank = await q(math.id, "10", type="single", answer="   ")
    solve = await q(math.id, "8", type="answer", answer="略")
    pending = await q(math.id, "9", type="single", answer="A", status="pending")
    not_in_bank = await q(unfinished.id, "1", type="single", answer="A")
    foreign_q = await q(foreign.id, "1", type="single", answer="A")

    group = QuestionMergeGroup(
        tenant_id=tenant.id, owner_id=teacher.id, fingerprint=uuid4().hex, main_question_id=main.id
    )
    seed.session.add(group)
    await seed.session.flush()
    main.merge_group_id = group.id
    member.merge_group_id = group.id

    tag = Tag(tenant_id=tenant.id, name="函数")
    other_tag = Tag(tenant_id=other.id, name="函数")
    seed.session.add_all([tag, other_tag])
    await seed.session.flush()
    everything = [
        single,
        multiple,
        fill,
        main,
        member,
        private,
        missing,
        blank,
        solve,
        pending,
        not_in_bank,
        foreign_q,
    ]
    seed.session.add_all(
        QuestionTag(
            tenant_id=x.tenant_id,
            question_id=x.id,
            tag_id=(tag if x.tenant_id == tenant.id else other_tag).id,
        )
        for x in everything
    )
    await seed.session.flush()
    return Pool(
        tenant=tenant,
        student=student,
        teacher_id=teacher.id,
        valid=frozenset({single.id, multiple.id, fill.id, main.id}),
        invalid=frozenset(
            x.id for x in (member, private, missing, blank, solve, pending, not_in_bank, foreign_q)
        ),
        single=single,
        fill=fill,
        private=private,
        missing=missing,
    )


async def test_random_and_tag_draws_stay_inside_the_pool(seed: SeedFactory) -> None:
    pool = await _pool(seed)
    seen: set[UUID] = set()
    for filters in (
        repo.PracticeFilters(),
        repo.PracticeFilters(tags=("函数",), subject="数学", stage="middle"),
    ):
        for _ in range(30):
            drawn = await repo.draw_questions(
                seed.session, tenant_id=pool.tenant.id, student_id=pool.student.id, filters=filters, limit=3
            )
            assert len(drawn) == 3
            seen.update(drawn)
    assert seen == pool.valid
    assert not seen & pool.invalid

    practicable = await repo.practicable_question_ids(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        question_ids=[*pool.valid, *pool.invalid],
    )
    assert practicable == pool.valid


async def test_by_mistake_excludes_private_and_missing_mistakes(seed: SeedFactory) -> None:
    pool = await _pool(seed)
    await apply_mistake_outcomes(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        outcomes=[(q.id, Decimal(0), Decimal(5)) for q in (pool.single, pool.private, pool.missing)],
        source=MistakeSource.ASSIGNMENT,
        source_id=uuid4(),
        now=now(),
    )
    for _ in range(10):
        drawn = await repo.draw_mistake_questions(
            seed.session,
            tenant_id=pool.tenant.id,
            student_id=pool.student.id,
            filters=repo.PracticeFilters(),
            question_ids=None,
            limit=10,
        )
        assert drawn == [pool.single.id]
    kept = await repo.draw_mistake_questions(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        filters=repo.PracticeFilters(),
        question_ids=[pool.private.id, pool.missing.id],
        limit=10,
    )
    assert kept == []

    options = await repo.practice_options(seed.session, tenant_id=pool.tenant.id, student_id=pool.student.id)
    assert options.tags == [("函数", 4)]
    assert options.subjects == ["数学"]
    assert options.stages == ["middle"]
    assert options.mistake_count == 1


async def test_submit_round_trip_on_postgres(seed: SeedFactory) -> None:
    pool = await _pool(seed)
    row = await repo.create_session(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        mode=PracticeMode.RANDOM,
        filters_json={},
        question_ids=[pool.single.id, pool.fill.id],
        now=now(),
    )
    answers = [
        repo.PracticeAnswer(question_id=pool.single.id, choice_keys=("B",)),
        repo.PracticeAnswer(question_id=pool.fill.id, text="三"),
    ]
    _, first = await repo.submit_practice(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        session_id=row.id,
        answers=answers,
        now=now(),
    )
    assert first.score is None
    assert [item["correct"] for item in first.items] == [False, None]

    _, second = await repo.submit_practice(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        session_id=row.id,
        answers=[repo.PracticeAnswer(question_id=pool.fill.id, self_judged_correct=True)],
        now=now(),
    )
    assert second.score == Decimal("50.00")

    stored = (
        await seed.session.execute(select(PracticeSession).where(PracticeSession.id == row.id))
    ).scalar_one()
    assert stored.finished_at is not None
    assert Decimal(str(stored.score)) == Decimal("50.00")
    assert [item["correct"] for item in stored.results or ()] == [False, True]

    book = (
        (await seed.session.execute(select(MistakeBook).where(MistakeBook.student_id == pool.student.id)))
        .scalars()
        .all()
    )
    assert [(m.question_id, m.source, m.source_id) for m in book] == [
        (pool.single.id, MistakeSource.PRACTICE, row.id)
    ]
    scores = await seed.session.execute(
        select(func.count()).select_from(SubmissionScore).where(SubmissionScore.tenant_id == pool.tenant.id)
    )
    assert scores.scalar_one() == 0


async def test_questions_in_the_students_unpublished_assignment_leave_the_pool(seed: SeedFactory) -> None:
    """终审 A-I1 在真实 PostgreSQL 上：``NOT EXISTS (assignment_items ⋈ submissions)``
    按「本人 + 未发布」排除，
    出题、``practicable``、会话读题三处同一口径；发布之后回到练习里。
    """
    pool = await _pool(seed)
    other_student = Student(tenant_id=pool.tenant.id, student_no="S2", name="同学")
    klass = TeachingClass(tenant_id=pool.tenant.id, name="一班", grade="七年级", school_year="2026")
    seed.session.add_all([other_student, klass])
    paper = await seed.paper(pool.tenant)
    assignment = Assignment(
        tenant_id=pool.tenant.id,
        paper_id=paper.id,
        title="未发布的作业",
        assignment_code=uuid4().hex[:8].upper(),
        total_score=Decimal("4"),
        created_by=pool.teacher_id,
    )
    seed.session.add(assignment)
    await seed.session.flush()
    seed.session.add(
        AssignmentItem(
            tenant_id=pool.tenant.id,
            assignment_id=assignment.id,
            question_id=pool.single.id,
            position=0,
            max_score=Decimal("4"),
            snapshot={},
        )
    )
    mine = Submission(
        tenant_id=pool.tenant.id,
        assignment_id=assignment.id,
        class_id=klass.id,
        student_id=pool.student.id,
        status=SubmissionStatus.AI_GRADED,
    )
    # 同一份作业里别人的提交已经发布——对我不算数。
    theirs = Submission(
        tenant_id=pool.tenant.id,
        assignment_id=assignment.id,
        class_id=klass.id,
        student_id=other_student.id,
        status=SubmissionStatus.PUBLISHED,
    )
    seed.session.add_all([mine, theirs])
    await seed.session.flush()
    session_row = await repo.create_session(
        seed.session,
        tenant_id=pool.tenant.id,
        student_id=pool.student.id,
        mode=PracticeMode.RANDOM,
        filters_json={},
        question_ids=[pool.single.id, pool.fill.id],
        now=now(),
    )

    async def drawn_union() -> set[UUID]:
        seen: set[UUID] = set()
        for _ in range(20):
            seen.update(
                await repo.draw_questions(
                    seed.session,
                    tenant_id=pool.tenant.id,
                    student_id=pool.student.id,
                    filters=repo.PracticeFilters(),
                    limit=4,
                )
            )
        return seen

    assert await drawn_union() == pool.valid - {pool.single.id}
    assert pool.single.id not in await repo.practicable_question_ids(
        seed.session, tenant_id=pool.tenant.id, student_id=pool.student.id, question_ids=list(pool.valid)
    )
    # 别的学生不受我的作业影响。
    assert pool.single.id in await repo.practicable_question_ids(
        seed.session, tenant_id=pool.tenant.id, student_id=other_student.id, question_ids=[pool.single.id]
    )
    snapshots = await repo.load_session_snapshots(seed.session, tenant_id=pool.tenant.id, row=session_row)
    assert [question_id for question_id, _ in snapshots] == [pool.fill.id]

    mine.status = SubmissionStatus.PUBLISHED
    await seed.session.flush()
    assert await drawn_union() == pool.valid
    snapshots = await repo.load_session_snapshots(seed.session, tenant_id=pool.tenant.id, row=session_row)
    assert [question_id for question_id, _ in snapshots] == [pool.single.id, pool.fill.id]
