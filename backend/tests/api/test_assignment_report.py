"""班级报表 ``getAssignmentReport``（docs/plan/13 Task 7、R21/R23）。

库里种的就是 ``tests/unit/test_teaching_analytics.py`` 的手算例子（3 生 × 4 题 × 2 标签）：

    q1 max=10 (代数)   q2 max=10 (代数, 应用题)   q3 max=5 (几何)   q4 max=5 (几何, 应用题)
    李四 10/10/5/5 = 30   王五 10/12(夹到 10)/5/缺 = 25   张三 5/5/0/0 = 10

一班还有两份不该进统计的提交（``assigned`` 与 ``ai_graded``）——``assignedCount = 5``、``gradedCount = 3``。
二班（同一位教师任教）一名满分学生；三班没人任教：教师的报表不含它，学校管理员的含。
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select

from jianti_adapters.db.enums import ClassTeacherRole, GradedBy, SubmissionStatus
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import AssignmentClass, AssignmentItem, ClassTeacher, TeachingClass
from tests.api._review_seed import add_student_submission, put_score, set_status
from tests.api._student_env import Homework, Q, SessionFactory, auth, make_homework
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

Q1 = Q(uuid4(), "answer", "甲", "", Decimal("10"))
Q2 = Q(uuid4(), "answer", "乙", "", Decimal("10"))
Q3 = Q(uuid4(), "answer", "丙", "", Decimal("5"))
Q4 = Q(uuid4(), "answer", "丁", "", Decimal("5"))
TAGS = {Q1.id: ["代数"], Q2.id: ["代数", "应用题"], Q3.id: ["几何"], Q4.id: ["几何", "应用题"]}


def _rate(earned: str, maximum: str) -> float:
    return float(Decimal(earned) / Decimal(maximum))


async def _new_class(
    session_factory: SessionFactory, klass: TeachingClass, name: str, *, teacher: UUID | None
) -> TeachingClass:
    async with session_factory() as session:
        other = TeachingClass(
            tenant_id=klass.tenant_id, name=name, grade="七年级", subject="数学", school_year="2026"
        )
        session.add(other)
        await session.flush()
        if teacher is not None:
            session.add(
                ClassTeacher(
                    tenant_id=klass.tenant_id, class_id=other.id, user_id=teacher, role=ClassTeacherRole.LEAD
                )
            )
        await session.commit()
        return other


async def _graded(
    session_factory: SessionFactory,
    hw: Homework,
    klass: TeachingClass,
    *,
    student_no: str,
    name: str,
    status: SubmissionStatus,
    scores: dict[UUID, str],
) -> UUID:
    extra = await add_student_submission(
        session_factory, hw, klass, student_no=student_no, name=name, status=status
    )
    for question_id, value in scores.items():
        await put_score(
            session_factory,
            tenant_id=klass.tenant_id,
            submission_id=extra.submission_id,
            question_id=question_id,
            score=Decimal(value),
            graded_by=GradedBy.TEACHER,
            confirmed=True,
        )
    return extra.student_id


async def _seed(
    session_factory: SessionFactory,
    teacher: SeededTeacher,
    student: SeededStudent,
    klass: TeachingClass,
) -> dict[str, Any]:
    hw = await make_homework(session_factory, teacher, student, klass, questions=(Q1, Q2, Q3, Q4))
    async with session_factory() as session:
        items = (
            await session.execute(
                select(AssignmentItem).where(AssignmentItem.assignment_id == hw.assignment_id)
            )
        ).scalars()
        for item in items:
            item.snapshot = {**item.snapshot, "tags": TAGS[item.question_id]}
        await session.commit()

    li = await _graded(
        session_factory,
        hw,
        klass,
        student_no="S0101",
        name="李四",
        status=SubmissionStatus.PUBLISHED,
        scores={Q1.id: "10", Q2.id: "10", Q3.id: "5", Q4.id: "5"},
    )
    wang = await _graded(
        session_factory,
        hw,
        klass,
        student_no="S0102",
        name="王五",
        status=SubmissionStatus.REVIEWED,
        scores={Q1.id: "10", Q2.id: "12", Q3.id: "5"},
    )
    zhang = await _graded(
        session_factory,
        hw,
        klass,
        student_no="S0103",
        name="张三",
        status=SubmissionStatus.REVIEWED,
        scores={Q1.id: "5", Q2.id: "5", Q3.id: "0", Q4.id: "0"},
    )
    # 待复核的一份：有分也不进统计。
    await _graded(
        session_factory,
        hw,
        klass,
        student_no="S0104",
        name="赵六",
        status=SubmissionStatus.AI_GRADED,
        scores={Q1.id: "1"},
    )
    await set_status(session_factory, hw.submission_id, SubmissionStatus.IN_PROGRESS)

    class_b = await _new_class(session_factory, klass, "七年级二班", teacher=teacher.user.id)
    class_c = await _new_class(session_factory, klass, "七年级三班", teacher=None)
    async with session_factory() as session:
        for other in (class_b, class_c):
            session.add(
                AssignmentClass(tenant_id=klass.tenant_id, assignment_id=hw.assignment_id, class_id=other.id)
            )
        await session.commit()
    qian = await _graded(
        session_factory,
        hw,
        class_b,
        student_no="S0201",
        name="钱七",
        status=SubmissionStatus.REVIEWED,
        scores={Q1.id: "10", Q2.id: "10", Q3.id: "5", Q4.id: "5"},
    )
    sun = await _graded(
        session_factory,
        hw,
        class_c,
        student_no="S0301",
        name="孙八",
        status=SubmissionStatus.REVIEWED,
        scores={Q1.id: "0", Q2.id: "0", Q3.id: "0", Q4.id: "0"},
    )
    return {
        "hw": hw,
        "li": li,
        "wang": wang,
        "zhang": zhang,
        "qian": qian,
        "sun": sun,
        "class_b": class_b,
        "class_c": class_c,
    }


async def test_report_matches_hand_computed_example_for_one_class(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    seed = await _seed(session_factory, seeded_teacher, seeded_student, seeded_class)
    hw: Homework = seed["hw"]
    response = await client.get(
        f"/assignments/{hw.assignment_id}/report",
        params={"classId": str(seeded_class.id)},
        headers=auth(mint_token()),
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "assignedCount": 5,
        "gradedCount": 3,
        "classAverageRate": _rate("65", "90"),  # (30 + 25 + 10) / (30 × 3)
        "students": [
            {"studentId": str(seed["li"]), "name": "李四", "earned": 30, "maximum": 30, "rate": 1.0},
            {
                "studentId": str(seed["wang"]),
                "name": "王五",
                "earned": 25,
                "maximum": 30,
                "rate": _rate("25", "30"),
            },
            {
                "studentId": str(seed["zhang"]),
                "name": "张三",
                "earned": 10,
                "maximum": 30,
                "rate": _rate("10", "30"),
            },
        ],
        "questions": [
            {"questionId": str(Q1.id), "position": 0, "earned": 25, "maximum": 30, "rate": _rate("25", "30")},
            {"questionId": str(Q2.id), "position": 1, "earned": 25, "maximum": 30, "rate": _rate("25", "30")},
            {"questionId": str(Q3.id), "position": 2, "earned": 10, "maximum": 15, "rate": _rate("10", "15")},
            {"questionId": str(Q4.id), "position": 3, "earned": 5, "maximum": 15, "rate": _rate("5", "15")},
        ],
        "tags": [
            {"tag": "几何", "earned": 15, "maximum": 30, "rate": 0.5},
            {"tag": "应用题", "earned": 30, "maximum": 45, "rate": _rate("30", "45")},
            {"tag": "代数", "earned": 50, "maximum": 60, "rate": _rate("50", "60")},
        ],
        "weakQuestionIds": [str(Q3.id), str(Q4.id)],
    }


async def test_report_without_filter_covers_taught_classes_only(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    seed = await _seed(session_factory, seeded_teacher, seeded_student, seeded_class)
    hw: Homework = seed["hw"]
    body = (await client.get(f"/assignments/{hw.assignment_id}/report", headers=auth(mint_token()))).json()
    assert body["assignedCount"] == 6  # 一班 5 + 二班 1；三班没人任教，不算
    assert body["gradedCount"] == 4
    assert {row["studentId"] for row in body["students"]} == {
        str(seed["li"]),
        str(seed["wang"]),
        str(seed["zhang"]),
        str(seed["qian"]),
    }

    # 没任教的班按 classId 过滤 → 404。
    response = await client.get(
        f"/assignments/{hw.assignment_id}/report",
        params={"classId": str(seed["class_c"].id)},
        headers=auth(mint_token()),
    )
    assert response.status_code == 404


async def test_school_admin_sees_whole_school_other_teacher_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    seeded_school_admin: User,
    seeded_second_teacher: User,
    mint_token: MintTokenFn,
) -> None:
    seed = await _seed(session_factory, seeded_teacher, seeded_student, seeded_class)
    hw: Homework = seed["hw"]
    admin = await client.get(
        f"/assignments/{hw.assignment_id}/report", headers=auth(mint_token(sub="u-school-admin-demo"))
    )
    assert admin.status_code == 200, admin.text
    assert admin.json()["assignedCount"] == 7
    assert admin.json()["gradedCount"] == 5
    assert str(seed["sun"]) in {row["studentId"] for row in admin.json()["students"]}
    only_c = await client.get(
        f"/assignments/{hw.assignment_id}/report",
        params={"classId": str(seed["class_c"].id)},
        headers=auth(mint_token(sub="u-school-admin-demo")),
    )
    assert only_c.status_code == 200
    assert [row["studentId"] for row in only_c.json()["students"]] == [str(seed["sun"])]

    other = await client.get(
        f"/assignments/{hw.assignment_id}/report", headers=auth(mint_token(sub="u-teacher-second-demo"))
    )
    assert other.status_code == 404
    student = await client.get(f"/assignments/{hw.assignment_id}/report", headers=auth(seeded_student.token))
    assert student.status_code == 404
    missing = await client.get(f"/assignments/{uuid4()}/report", headers=auth(mint_token()))
    assert missing.status_code == 404


async def test_report_with_no_graded_submissions(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class, questions=(Q1,))
    body = (await client.get(f"/assignments/{hw.assignment_id}/report", headers=auth(mint_token()))).json()
    assert body["assignedCount"] == 1 and body["gradedCount"] == 0
    assert body["classAverageRate"] is None
    # 终审 B-I3 / C-I5：没有已评提交 = 没有数据，``rate`` 为 null、不算薄弱
    # （原来断言的「全部薄弱、rate 0」是错的）。
    assert body["students"] == [] and body["weakQuestionIds"] == []
    assert body["questions"][0]["rate"] is None
    assert all(tag["rate"] is None for tag in body["tags"])


async def test_report_with_some_questions_rated_and_some_without_data(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    """部分题有数据、部分没有（0 分题没有可算的分母）：有数据的照常算率、判薄弱；没数据的 ``rate`` 为 null、
    不算薄弱，只挂在它上面的知识点也是 null、排在最后（终审 B-I3 / C-I5）。
    """
    zero = Q(uuid4(), "answer", "戊", "", Decimal("0"))
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(Q1, zero)
    )
    tags = {Q1.id: ["代数"], zero.id: ["附加"]}
    async with session_factory() as session:
        items = (
            await session.execute(
                select(AssignmentItem).where(AssignmentItem.assignment_id == hw.assignment_id)
            )
        ).scalars()
        for item in items:
            item.snapshot = {**item.snapshot, "tags": tags[item.question_id]}
        await session.commit()
    await _graded(
        session_factory,
        hw,
        seeded_class,
        student_no="S0901",
        name="赵一",
        status=SubmissionStatus.REVIEWED,
        scores={Q1.id: "3", zero.id: "0"},
    )
    body = (await client.get(f"/assignments/{hw.assignment_id}/report", headers=auth(mint_token()))).json()
    assert body["gradedCount"] == 1
    questions = {row["questionId"]: row["rate"] for row in body["questions"]}
    assert questions == {str(Q1.id): 0.3, str(zero.id): None}
    assert body["weakQuestionIds"] == [str(Q1.id)]
    assert [(row["tag"], row["rate"]) for row in body["tags"]] == [("代数", 0.3), ("附加", None)]
