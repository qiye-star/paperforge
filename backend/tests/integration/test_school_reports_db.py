"""学校级报表取数（阶段 14 C4）在真实 PostgreSQL 上的对账。

``tests/api`` 跑在内存 SQLite 上，聚合的类型行为（``SUM``/``CASE`` 的 ``Numeric``、``COUNT(DISTINCT)``、
``GROUP BY COALESCE``）与 PostgreSQL 不同，这里种一份小数据，逐值断言仓储返回值，并与同库里用原生 SQL 另算
的结果对账。手算：一班两名已评学生 23/25 与 10/25（Q2 分值 12 夹到 10 的那份另计），别校数据不得进入。
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    Student,
    Submission,
    SubmissionScore,
    TeachingClass,
    Tenant,
)
from jianti_adapters.teaching import school_report_repository as repo
from jianti_domains.teaching import school_reports as calc
from tests.integration._seed import SeedFactory

T0 = datetime(2026, 9, 1, tzinfo=UTC)


async def _school(
    seed: SeedFactory, session: AsyncSession, tenant: Tenant, teacher: UUID, tag: str
) -> tuple[UUID, UUID]:
    klass = TeachingClass(tenant_id=tenant.id, name=f"{tag}一班", grade="七年级", school_year="2026")
    session.add(klass)
    document = await seed.document(tenant.id, status="complete", created_by=teacher)
    section = await seed.section(document)
    questions = [
        await seed.question(document, section, str(i), status="approved", created_by=None) for i in (1, 2)
    ]
    paper = await seed.paper(tenant, created_by=teacher)
    assignment = Assignment(
        tenant_id=tenant.id,
        paper_id=paper.id,
        title=f"{tag}作业",
        assignment_code=f"C{uuid4().hex[:7].upper()}",
        created_by=teacher,
        created_at=T0,
    )
    session.add(assignment)
    await session.flush()
    session.add(AssignmentClass(tenant_id=tenant.id, assignment_id=assignment.id, class_id=klass.id))
    for position, (question, tags) in enumerate(zip(questions, (["代数"], ["代数", "几何"]), strict=True)):
        session.add(
            AssignmentItem(
                tenant_id=tenant.id,
                assignment_id=assignment.id,
                question_id=question.id,
                position=position,
                max_score=Decimal(10),
                snapshot={"tags": tags},
            )
        )
    for number, status, scores in (
        ("1", "published", ("10", "8")),
        ("2", "reviewed", ("5", "12")),  # 12 超满分，夹到 10
        ("3", "submitted", ()),
        ("4", "assigned", ()),
    ):
        student = Student(tenant_id=tenant.id, student_no=f"{tag}{number}", name=f"学生{number}")
        session.add(student)
        await session.flush()
        session.add(ClassStudent(tenant_id=tenant.id, class_id=klass.id, student_id=student.id))
        submission = Submission(
            tenant_id=tenant.id,
            assignment_id=assignment.id,
            class_id=klass.id,
            student_id=student.id,
            status=status,
        )
        session.add(submission)
        await session.flush()
        for question, value in zip(questions, scores, strict=False):
            session.add(
                SubmissionScore(
                    tenant_id=tenant.id,
                    submission_id=submission.id,
                    question_id=question.id,
                    score=Decimal(value),
                    graded_by="teacher",
                )
            )
    await session.flush()
    return klass.id, assignment.id


async def test_repository_numbers_on_postgres(db_session: AsyncSession, seed: SeedFactory) -> None:
    home = await seed.tenant(kind="school", name="本校")
    other = await seed.tenant(kind="school", name="外校")
    t_home = await seed.user(display_name="本校教师")
    t_other = await seed.user(display_name="外校教师")
    await seed.tenant_member(home, t_home)
    await seed.tenant_member(other, t_other)
    class_id, assignment_id = await _school(seed, db_session, home, t_home.id, "本")
    await _school(seed, db_session, other, t_other.id, "外")

    counts = await repo.submission_counts(db_session, tenant_id=home.id, since=None, until=None)
    assert (counts.assigned, counts.submitted, counts.graded) == (4, 3, 2)
    assert await repo.count_assignments(db_session, tenant_id=home.id, since=None, until=None) == 1

    totals = await repo.graded_totals(db_session, tenant_id=home.id, since=None, until=None)
    assert sorted((t.total.earned, t.total.maximum) for t in totals) == [
        (Decimal("15.00"), Decimal("20.00")),  # 5 + 10（12 被夹到 10）
        (Decimal("18.00"), Decimal("20.00")),  # 10 + 8
    ]
    assert {t.class_id for t in totals} == {class_id}
    assert calc.average_rate(
        earned=sum((t.total.earned for t in totals), Decimal(0)),
        maximum=sum((t.total.maximum for t in totals), Decimal(0)),
    ) == Decimal("0.8250")  # 33/40

    cells = await repo.mastery_cells(db_session, tenant_id=home.id, since=None, until=None)
    by_tags = {cell.tags: (cell.earned, cell.maximum) for cell in cells}
    assert by_tags == {
        ("代数",): (Decimal("15.00"), Decimal("20.00")),  # Q1：10 + 5
        ("代数", "几何"): (Decimal("18.00"), Decimal("20.00")),  # Q2：8 + 10
    }
    weak = calc.weak_tags(cells)
    assert weak == ()  # 代数 33/40、几何 18/20 都不弱

    rows, total = await repo.list_assignments(
        db_session, tenant_id=home.id, class_id=class_id, teacher_id=t_home.id, since=T0, until=T0,
        limit=10, offset=0,
    )  # fmt: skip
    assert total == 1 and rows[0].id == assignment_id
    assert rows[0].teacher_name == "本校教师" and rows[0].classes == ((class_id, "本一班"),)
    assert (rows[0].counts.assigned, rows[0].counts.submitted, rows[0].counts.graded) == (4, 3, 2)

    classes = await repo.list_classes(db_session, tenant_id=home.id, since=None, until=None)
    assert [(c.name, c.student_count, c.assignment_count) for c in classes] == [("本一班", 4, 1)]

    usage = {
        u.display_name: u
        for u in await repo.teacher_usage(db_session, tenant_id=home.id, since=None, until=None)
    }
    assert set(usage) == {"本校教师"}
    mine = usage["本校教师"]
    # 文档 1（上传者 = 教师）、卷 1、作业 1、入库题 2（题无 created_by，有效创建者取文档上传者）
    assert (mine.uploads, mine.papers, mine.assignments, mine.banked_questions) == (1, 1, 1, 2)
    assert mine.model_calls == 0 and mine.cost_cny is None

    # 原生 SQL 对账：全校 Σ得分（夹到题满分）
    earned = (
        await db_session.execute(
            text(
                """
                SELECT SUM(LEAST(GREATEST(sc.score, 0), ai.max_score))
                FROM submissions s
                JOIN submission_scores sc ON sc.submission_id = s.id
                JOIN assignment_items ai
                  ON ai.assignment_id = s.assignment_id AND ai.question_id = sc.question_id
                WHERE s.tenant_id = :t AND s.status IN ('reviewed', 'published')
                """
            ),
            {"t": home.id},
        )
    ).scalar_one()
    assert Decimal(earned) == Decimal("33")
