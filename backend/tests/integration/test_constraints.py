"""分节唯一索引、部分唯一索引、RESTRICT 外键、幂等键唯一约束（docs/rebuild/04 §4.5）。

用 tests/integration/_helpers.py::assert_violates 在 SAVEPOINT 里触发违例并回滚，
外层测试事务保持可用；异常里的 ``constraint_name`` 同时钉住"哪条不变量"和
"命名约定是否生效"两件事。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import delete, insert, select

from jianti_adapters.db.models import (
    Assignment,
    AssignmentItem,
    ClassStudent,
    ExtractionRun,
    Paper,
    PaperItem,
    Question,
    QuestionFolder,
    QuestionRegion,
    Student,
    Submission,
    SubmissionScore,
    Tag,
    TeachingClass,
    UsageRecord,
)
from jianti_adapters.db.models.bank import QuestionAsset
from tests.integration._helpers import assert_violates
from tests.integration._seed import SeedFactory

# ── 分节唯一：题号在【节】内唯一，不再要求全卷唯一（决策 18）──────────────


async def test_same_number_in_two_sections_of_one_document_is_allowed(seed) -> None:
    bundle = await seed.bundle()
    section_2 = await seed.section(bundle.document, ordinal=1, label="第二节")
    await seed.question(bundle.document, bundle.section, "1")
    await seed.question(bundle.document, section_2, "1")  # 不应报错


async def test_duplicate_number_within_one_section_violates_unique(seed) -> None:
    bundle = await seed.bundle()
    await seed.question(bundle.document, bundle.section, "1")

    dup_stmt = insert(Question).values(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        section_id=bundle.section.id,
        number="1",
        type="single",
        stem="dup",
        answer="A",
        analysis="",
        answer_status="present",
        page_number=1,
        bbox={"x": 0, "y": 0, "width": 10, "height": 10},
        status="pending",
        confidence=0.5,
        score=0,
        visibility="private",
    )
    await assert_violates(
        seed.session, dup_stmt, constraint="uq_questions_document_id_section_id_number"
    )


# ── extraction_runs.idempotency_key 唯一，NULL 不参与唯一性 ────────────────


async def test_duplicate_extraction_run_idempotency_key_violates_unique(seed) -> None:
    bundle = await seed.bundle()
    await seed.extraction_run(bundle.document, 1, idempotency_key="doc:page1")

    dup_stmt = insert(ExtractionRun).values(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        page_number=1,
        provider="anthropic-messages",
        model="claude",
        status="complete",
        idempotency_key="doc:page1",
    )
    await assert_violates(seed.session, dup_stmt, constraint="uq_extraction_runs_idempotency_key")


async def test_null_idempotency_key_rows_coexist(seed) -> None:
    bundle = await seed.bundle()
    await seed.extraction_run(bundle.document, 1, idempotency_key=None)
    await seed.extraction_run(bundle.document, 2, idempotency_key=None)  # 不应报错


# ── question_assets(question_id, option_key) 部分唯一 ──────────────────────


async def test_duplicate_option_key_on_same_question_violates_partial_unique(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="option", option_key="A")

    dup_stmt = insert(QuestionAsset).values(
        tenant_id=question.tenant_id,
        question_id=question.id,
        kind="figure",
        role="option",
        option_key="A",
        bbox={"x": 0, "y": 0, "width": 10, "height": 10},
    )
    await assert_violates(
        seed.session, dup_stmt, constraint="uq_question_assets_question_id_option_key"
    )


async def test_multiple_null_option_keys_coexist(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.question_asset(question, role="question", option_key=None)
    await seed.question_asset(question, role="answer", option_key=None)  # 不应报错


async def test_same_option_key_on_different_questions_is_allowed(seed) -> None:
    bundle = await seed.bundle()
    q1 = await seed.question(bundle.document, bundle.section, "1")
    q2 = await seed.question(bundle.document, bundle.section, "2")
    await seed.question_asset(q1, role="option", option_key="A")
    await seed.question_asset(q2, role="option", option_key="A")  # 不应报错——不同题


# ── RESTRICT：已被引用的题目/试卷/学生不能删 ────────────────────────────


async def test_deleting_question_referenced_by_paper_items_raises_restrict(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    paper = await _make_paper(seed, bundle.tenant.id)
    seed.session.add(
        PaperItem(
            tenant_id=bundle.tenant.id,
            paper_id=paper.id,
            question_id=question.id,
            position=1,
            score=5,
            section_id="objective",
        )
    )
    await seed.session.flush()

    await assert_violates(
        seed.session,
        delete(Question).where(Question.id == question.id),
        constraint="fk_paper_items_question_id_questions",
    )


async def test_deleting_question_referenced_by_assignment_items_raises_restrict(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    paper = await _make_paper(seed, bundle.tenant.id)
    assignment = await _make_assignment(seed, bundle.tenant.id, paper.id)
    seed.session.add(
        AssignmentItem(
            tenant_id=bundle.tenant.id,
            assignment_id=assignment.id,
            question_id=question.id,
            position=1,
            max_score=5,
            snapshot={},
        )
    )
    await seed.session.flush()

    await assert_violates(
        seed.session,
        delete(Question).where(Question.id == question.id),
        constraint="fk_assignment_items_question_id_questions",
    )


async def test_deleting_question_referenced_by_submission_scores_raises_restrict(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    paper = await _make_paper(seed, bundle.tenant.id)
    assignment = await _make_assignment(seed, bundle.tenant.id, paper.id)
    klass = await _make_class(seed, bundle.tenant.id)
    student = await _make_student(seed, bundle.tenant.id)
    submission = await _make_submission(seed, bundle.tenant.id, assignment.id, klass.id, student.id)
    seed.session.add(
        SubmissionScore(
            tenant_id=bundle.tenant.id, submission_id=submission.id, question_id=question.id, score=5
        )
    )
    await seed.session.flush()

    await assert_violates(
        seed.session,
        delete(Question).where(Question.id == question.id),
        constraint="fk_submission_scores_question_id_questions",
    )


async def test_deleting_paper_referenced_by_assignments_raises_restrict(seed) -> None:
    bundle = await seed.bundle()
    paper = await _make_paper(seed, bundle.tenant.id)
    await _make_assignment(seed, bundle.tenant.id, paper.id)

    await assert_violates(
        seed.session,
        delete(Paper).where(Paper.id == paper.id),
        constraint="fk_assignments_paper_id_papers",
    )


async def test_deleting_student_referenced_by_class_students_raises_restrict(seed) -> None:
    bundle = await seed.bundle()
    klass = await _make_class(seed, bundle.tenant.id)
    student = await _make_student(seed, bundle.tenant.id)
    seed.session.add(ClassStudent(tenant_id=bundle.tenant.id, class_id=klass.id, student_id=student.id))
    await seed.session.flush()

    await assert_violates(
        seed.session,
        delete(Student).where(Student.id == student.id),
        constraint="fk_class_students_student_id_students",
    )


# ── CASCADE / SET NULL 反向对照 ──────────────────────────────────────────


async def test_deleting_document_cascades_pages_and_questions(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    page_id = bundle.page.id
    question_id = question.id

    await seed.session.delete(bundle.document)
    await seed.session.flush()

    page_cls = bundle.page.__class__
    remaining_page = (
        await seed.session.execute(select(page_cls).where(page_cls.id == page_id))
    ).first()
    remaining_question = (
        await seed.session.execute(select(Question).where(Question.id == question_id))
    ).first()
    assert remaining_page is None
    assert remaining_question is None


async def test_deleting_folder_sets_question_folder_id_null(seed) -> None:
    bundle = await seed.bundle()
    folder = QuestionFolder(tenant_id=bundle.tenant.id, name="文件夹")
    seed.session.add(folder)
    await seed.session.flush()
    question = await seed.question(bundle.document, bundle.section, "1", folder_id=folder.id)

    await seed.session.delete(folder)
    await seed.session.flush()
    await seed.session.refresh(question)
    assert question.folder_id is None


async def test_deleting_page_sets_region_page_id_null(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    region = QuestionRegion(
        tenant_id=bundle.tenant.id,
        question_id=question.id,
        page_id=bundle.page.id,
        page_number=1,
        bbox={"x": 0, "y": 0, "width": 10, "height": 10},
    )
    seed.session.add(region)
    await seed.session.flush()

    await seed.session.delete(bundle.page)
    await seed.session.flush()
    await seed.session.refresh(region)
    assert region.page_id is None


async def test_deleting_document_sets_usage_record_document_id_null(seed) -> None:
    bundle = await seed.bundle()
    record = UsageRecord(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        scope="platform",
        purpose="page_extraction",
        provider="anthropic-messages",
        model="claude",
    )
    seed.session.add(record)
    await seed.session.flush()

    await seed.session.delete(bundle.document)
    await seed.session.flush()
    await seed.session.refresh(record)
    assert record.document_id is None


# ── 决策 1 修正的旧缺陷：tags 现在带 tenant_id ───────────────────────────


async def test_tags_table_has_tenant_id(seed) -> None:
    bundle = await seed.bundle()
    tag = Tag(tenant_id=bundle.tenant.id, name="几何")
    seed.session.add(tag)
    await seed.session.flush()
    assert tag.tenant_id == bundle.tenant.id


# ── 局部构造辅助（避免在每个测试里重复这几张表的样板代码）───────────────


async def _make_paper(seed: SeedFactory, tenant_id: UUID) -> Paper:
    paper = Paper(tenant_id=tenant_id, title="测试试卷", settings={})
    seed.session.add(paper)
    await seed.session.flush()
    return paper


async def _make_assignment(seed: SeedFactory, tenant_id: UUID, paper_id: UUID) -> Assignment:
    assignment = Assignment(
        tenant_id=tenant_id,
        paper_id=paper_id,
        title="测试作业",
        assignment_code=f"code-{paper_id}",
        status="active",
        answer_mode="both",
        total_score=0,
    )
    seed.session.add(assignment)
    await seed.session.flush()
    return assignment


async def _make_class(seed: SeedFactory, tenant_id: UUID) -> TeachingClass:
    klass = TeachingClass(tenant_id=tenant_id, name="一班", grade="七年级", school_year="2026")
    seed.session.add(klass)
    await seed.session.flush()
    return klass


async def _make_student(seed: SeedFactory, tenant_id: UUID) -> Student:
    student = Student(tenant_id=tenant_id, student_no="S001", name="学生一")
    seed.session.add(student)
    await seed.session.flush()
    return student


async def _make_submission(
    seed: SeedFactory, tenant_id: UUID, assignment_id: UUID, class_id: UUID, student_id: UUID
) -> Submission:
    submission = Submission(
        tenant_id=tenant_id,
        assignment_id=assignment_id,
        class_id=class_id,
        student_id=student_id,
        status="assigned",
    )
    seed.session.add(submission)
    await seed.session.flush()
    return submission
