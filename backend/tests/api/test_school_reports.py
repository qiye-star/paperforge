"""学校级报表（阶段 14 C4）：``/school/assignments`` 与
``/school/reports/{overview,classes,mastery,teachers}``。

验收项是「与手工抽样一致」：这里种一所有 3 个班（一班、二班、空的三班）/ 3 名学生 / 2 份作业 /
若干评分的学校，
每个数字有两条独立的来源——

1. 文件顶部注释里**手算**出的字面量（每步加总写在旁边）；
2. 测试内用**原生 SQL**（``text()``，不经过 ORM、不复用产品代码的任何函数）另算一遍班级得分合计与满分合计，
   再与接口返回的平均得分率逐值断言。

种子（本校 = ``seeded_teacher.home_tenant``；教师一 ``t1`` = seeded_teacher、
教师二 ``t2`` = seeded_second_teacher）::

    题：Q1 满分10 代数 / Q2 满分10 代数+应用题 / Q3 满分5 几何 / Q4 满分20 几何+应用题+概率
    HW1（t1，2026-09-01，一班+二班，题 Q1 Q2 Q3）
        s1(一班) published   10 + 8 + 5      = 23 / 25
        s2(一班) reviewed     5 + 5 + 0      = 10 / 25
        s3(二班) reviewed    10 + 12→10 + 2  = 22 / 25   （Q2 超满分，夹到 10）
    HW2（t2，2026-09-15，一班+二班，题 Q4）
        s1(一班) assigned      —
        s2(一班) submitted     —（已交，还没批）
        s3(二班) published   12 / 20

    全校：布置 6，已交 5（不含 assigned），已评 4；完成率 5/6 = 0.8333；平均得分率 (23+10+22+12)/(25+25+25+20)
    = 67/95 = 0.7053；分布（得分率 92 / 40 / 88 / 60）→ 0-59:1, 60-69:1（恰好 60）, 70-79:0,
    80-89:1, 90-100:1。
    知识点（全校）：代数 (15+13+10+10)/(20+20+10+10) = 48/60 = 0.8；应用题 (13+10+12)/(20+10+20) = 35/50 = 0.7
    （恰好等于阈值，**不算**薄弱）；几何 (5+2+12)/(10+5+20) = 19/35 = 0.5429；概率 12/20 = 0.6。
    薄弱 = [几何 0.5429, 概率 0.6]。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import text

from jianti_adapters.db.enums import (
    ClassTeacherRole,
    DocumentStatus,
    GradedBy,
    MembershipRole,
    MembershipStatus,
    ModelProfileScope,
    QuestionStatus,
    QuestionType,
    SubmissionStatus,
    TenantKind,
    TenantStatus,
    UsagePurpose,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question, QuestionMergeGroup
from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    ClassTeacher,
    Student,
    Submission,
    SubmissionScore,
    TeachingClass,
)
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME
from tests.api._student_env import SessionFactory, auth
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

ADMIN_SUB = "u-school-admin-demo"


def utc(month: int, day: int) -> datetime:
    return datetime(2026, month, day, 8, 0, tzinfo=UTC)


@dataclass
class World:
    tenant: UUID
    t1: UUID
    t2: UUID
    admin: UUID
    class_a: UUID
    class_b: UUID
    class_c: UUID
    hw1: UUID
    hw2: UUID
    other_tenant: UUID
    other_class: UUID
    other_assignment: UUID


def _bbox() -> dict[str, float]:
    return {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}


async def _class(session: Any, tenant: UUID, name: str, teacher: UUID | None) -> UUID:
    klass = TeachingClass(tenant_id=tenant, name=name, grade="七年级", subject="数学", school_year="2026")
    session.add(klass)
    await session.flush()
    if teacher is not None:
        session.add(
            ClassTeacher(tenant_id=tenant, class_id=klass.id, user_id=teacher, role=ClassTeacherRole.LEAD)
        )
    return klass.id


async def _assignment(
    session: Any,
    tenant: UUID,
    teacher: UUID,
    title: str,
    created_at: datetime,
    classes: list[UUID],
    items: list[tuple[UUID, int, str, list[str]]],
) -> UUID:
    assignment = Assignment(
        tenant_id=tenant,
        paper_id=uuid4(),
        title=title,
        assignment_code=uuid4().hex[:8].upper(),
        total_score=sum(Decimal(m) for _, m, _, _ in items),
        created_by=teacher,
        created_at=created_at,
    )
    session.add(assignment)
    await session.flush()
    for class_id in classes:
        session.add(AssignmentClass(tenant_id=tenant, assignment_id=assignment.id, class_id=class_id))
    for position, (question_id, max_score, _label, tags) in enumerate(items):
        session.add(
            AssignmentItem(
                tenant_id=tenant,
                assignment_id=assignment.id,
                question_id=question_id,
                position=position,
                max_score=Decimal(max_score),
                snapshot={"stem": _label, "tags": tags},
            )
        )
    return assignment.id


async def _submission(
    session: Any,
    tenant: UUID,
    assignment: UUID,
    class_id: UUID,
    student: UUID,
    status: SubmissionStatus,
    scores: dict[UUID, str] | None = None,
) -> None:
    row = Submission(
        tenant_id=tenant, assignment_id=assignment, class_id=class_id, student_id=student, status=status
    )
    session.add(row)
    await session.flush()
    for question_id, value in (scores or {}).items():
        session.add(
            SubmissionScore(
                tenant_id=tenant,
                submission_id=row.id,
                question_id=question_id,
                score=Decimal(value),
                graded_by=GradedBy.TEACHER,
            )
        )


Q1, Q2, Q3, Q4 = (uuid4() for _ in range(4))


@pytest.fixture
async def world(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_second_teacher: User,
    seeded_school_admin: User,
) -> World:
    home = seeded_teacher.home_tenant.id
    other = seeded_teacher.other_tenant.id
    t1, t2 = seeded_teacher.user.id, seeded_second_teacher.id
    async with session_factory() as session:
        class_a = await _class(session, home, "七年级一班", t1)
        class_b = await _class(session, home, "七年级二班", t2)
        class_c = await _class(session, home, "七年级三班", None)
        s1, s3 = seeded_student.student.id, seeded_second_student.student.id
        s2 = Student(tenant_id=home, student_no="S0003", name="学生乙")
        session.add(s2)
        await session.flush()
        for cls, student in ((class_a, s1), (class_a, s2.id), (class_b, s3)):
            session.add(ClassStudent(tenant_id=home, class_id=cls, student_id=student))

        hw1 = await _assignment(
            session,
            home,
            t1,
            "第一单元作业",
            utc(9, 1),
            [class_a, class_b],
            [(Q1, 10, "题一", ["代数"]), (Q2, 10, "题二", ["代数", "应用题"]), (Q3, 5, "题三", ["几何"])],
        )
        hw2 = await _assignment(
            session,
            home,
            t2,
            "第二单元作业",
            utc(9, 15),
            [class_a, class_b],
            [(Q4, 20, "题四", ["几何", "应用题", "概率"])],
        )
        pub, rev = SubmissionStatus.PUBLISHED, SubmissionStatus.REVIEWED
        await _submission(session, home, hw1, class_a, s1, pub, {Q1: "10", Q2: "8", Q3: "5"})
        await _submission(session, home, hw1, class_a, s2.id, rev, {Q1: "5", Q2: "5", Q3: "0"})
        await _submission(session, home, hw1, class_b, s3, rev, {Q1: "10", Q2: "12", Q3: "2"})
        await _submission(session, home, hw2, class_a, s1, SubmissionStatus.ASSIGNED)
        await _submission(session, home, hw2, class_a, s2.id, SubmissionStatus.SUBMITTED)
        await _submission(session, home, hw2, class_b, s3, pub, {Q4: "12"})

        # ── 别校：同样有已评作业、教师、文档、卷、用量——一个数字都不该漏进本校报表 ──
        stranger = User(
            casdoor_id="u-stranger", email="x@example.com", display_name="外校教师",
            pool=UserPool.BIZ, status=UserStatus.ACTIVE,
        )  # fmt: skip
        session.add(stranger)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=other, user_id=stranger.id, role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )  # fmt: skip
        other_class = await _class(session, other, "外校一班", stranger.id)
        foreign_student = Student(tenant_id=other, student_no="X1", name="外校学生")
        session.add(foreign_student)
        await session.flush()
        session.add(ClassStudent(tenant_id=other, class_id=other_class, student_id=foreign_student.id))
        other_assignment = await _assignment(
            session,
            other,
            stranger.id,
            "外校作业",
            utc(9, 2),
            [other_class],
            [(uuid4(), 10, "外", ["外校标签"])],
        )
        await session.flush()
        item = (
            await session.execute(
                text("SELECT question_id FROM assignment_items WHERE tenant_id = :t"), {"t": other.hex}
            )
        ).scalar_one()
        await _submission(
            session, other, other_assignment, other_class, foreign_student.id, pub, {UUID(item): "1"}
        )
        session.add(Paper(tenant_id=other, title="外校卷", created_by=stranger.id, created_at=utc(9, 3)))
        session.add(
            Document(
                tenant_id=other, name="外校文档", mime_type="application/pdf", page_count=1,
                status=DocumentStatus.COMPLETE, created_by=stranger.id, created_at=utc(9, 3),
            )
        )  # fmt: skip
        session.add(_usage(other, stranger.id, "9.99", utc(9, 3)))
        await session.commit()
    return World(
        tenant=home, t1=t1, t2=t2, admin=seeded_school_admin.id, class_a=class_a, class_b=class_b,
        class_c=class_c, hw1=hw1, hw2=hw2, other_tenant=other, other_class=other_class,
        other_assignment=other_assignment,
    )  # fmt: skip


def _usage(tenant: UUID, user: UUID, cost: str | None, created_at: datetime) -> UsageRecord:
    return UsageRecord(
        tenant_id=tenant,
        user_id=user,
        scope=ModelProfileScope.PLATFORM,
        purpose=UsagePurpose.PAGE_EXTRACTION,
        provider="anthropic-messages",
        model="claude",
        cost_cny=None if cost is None else Decimal(cost),
        created_at=created_at,
    )


def _get(client: AsyncClient, mint_token: MintTokenFn, path: str, **params: Any):
    return client.get(path, params=params, headers=auth(mint_token(sub=ADMIN_SUB)))


# ── 概览 ────────────────────────────────────────────────────────────────────


async def test_overview_numbers_match_hand_computation(
    client: AsyncClient, mint_token: MintTokenFn, world: World
) -> None:
    response = await _get(client, mint_token, "/school/reports/overview")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["assignmentCount"] == 2
    assert body["assignedCount"] == 6
    assert body["submittedCount"] == 5
    assert body["gradedCount"] == 4
    assert body["completionRate"] == 0.8333  # 5/6
    assert body["averageRate"] == 0.7053  # 67/95 = 0.70526
    assert {b["label"]: b["count"] for b in body["distribution"]} == {
        "0-59": 1,
        "60-69": 1,
        "70-79": 0,
        "80-89": 1,
        "90-100": 1,
    }
    assert [(b["lower"], b["upper"]) for b in body["distribution"]] == [
        (0, 59), (60, 69), (70, 79), (80, 89), (90, 100),
    ]  # fmt: skip
    assert body["weakTags"] == [
        {"tag": "几何", "earned": 19.0, "maximum": 35.0, "rate": 0.5429},
        {"tag": "概率", "earned": 12.0, "maximum": 20.0, "rate": 0.6},
    ]  # 应用题恰好 0.7，不在其中；外校标签不在其中


async def test_overview_average_matches_independent_sql(
    client: AsyncClient, mint_token: MintTokenFn, world: World, session_factory: SessionFactory
) -> None:
    """用原生 SQL 另算一遍全校 Σ得分 / Σ满分 与已评 / 已交份数，与接口逐值对账。"""
    async with session_factory() as session:
        earned, maximum = (
            await session.execute(
                text(
                    """
                    SELECT SUM(MIN(MAX(sc.score, 0), ai.max_score)),
                           (SELECT SUM(m.mx) FROM submissions s2
                              JOIN (SELECT assignment_id, SUM(max_score) AS mx FROM assignment_items
                                    GROUP BY assignment_id) m ON m.assignment_id = s2.assignment_id
                             WHERE s2.tenant_id = :t AND s2.status IN ('reviewed', 'published'))
                    FROM submissions s
                    JOIN submission_scores sc ON sc.submission_id = s.id
                    JOIN assignment_items ai
                      ON ai.assignment_id = s.assignment_id AND ai.question_id = sc.question_id
                    WHERE s.tenant_id = :t AND s.status IN ('reviewed', 'published')
                    """
                ),
                {"t": world.tenant.hex},
            )
        ).one()
        counts = (
            await session.execute(
                text(
                    """
                    SELECT COUNT(*),
                           SUM(CASE WHEN status NOT IN ('assigned', 'in_progress') THEN 1 ELSE 0 END),
                           SUM(CASE WHEN status IN ('reviewed', 'published') THEN 1 ELSE 0 END)
                    FROM submissions WHERE tenant_id = :t
                    """
                ),
                {"t": world.tenant.hex},
            )
        ).one()
    assert (Decimal(str(earned)), Decimal(str(maximum))) == (Decimal("67"), Decimal("95"))
    body = (await _get(client, mint_token, "/school/reports/overview")).json()
    assert body["averageRate"] == float(round(Decimal(str(earned)) / Decimal(str(maximum)), 4))
    assert (body["assignedCount"], body["submittedCount"], body["gradedCount"]) == tuple(counts)
    assert body["completionRate"] == float(round(Decimal(counts[1]) / Decimal(counts[0]), 4))


async def test_overview_date_filters_on_assignment_created_at(
    client: AsyncClient, mint_token: MintTokenFn, world: World
) -> None:
    # since 09-10：只有 HW2（12/20，60%；三份提交，已交 2，已评 1）
    body = (await _get(client, mint_token, "/school/reports/overview", since="2026-09-10T00:00:00Z")).json()
    assert (body["assignmentCount"], body["assignedCount"], body["submittedCount"], body["gradedCount"]) == (
        1,
        3,
        2,
        1,
    )
    assert body["completionRate"] == 0.6667
    assert body["averageRate"] == 0.6
    assert {b["label"]: b["count"] for b in body["distribution"]}["60-69"] == 1
    # 全是 0.6：应用题 (12/20)、几何、概率——率相同按名字码位排序
    assert [t["tag"] for t in body["weakTags"]] == ["几何", "应用题", "概率"]
    # until 09-10：只有 HW1（23+10+22 = 55 / 75）
    body = (await _get(client, mint_token, "/school/reports/overview", until="2026-09-10T00:00:00Z")).json()
    assert (body["assignmentCount"], body["assignedCount"], body["submittedCount"], body["gradedCount"]) == (
        1,
        3,
        3,
        3,
    )
    assert body["completionRate"] == 1.0
    assert body["averageRate"] == 0.7333  # 55/75
    # 没有作业落在区间里：一切为 null / 0，不是错误
    body = (await _get(client, mint_token, "/school/reports/overview", since="2027-01-01T00:00:00Z")).json()
    assert body["assignmentCount"] == 0 and body["completionRate"] is None and body["averageRate"] is None
    assert body["weakTags"] == [] and sum(b["count"] for b in body["distribution"]) == 0
    # 不带时区的时间当 UTC
    naive = (await _get(client, mint_token, "/school/reports/overview", since="2026-09-10T00:00:00")).json()
    assert naive["assignmentCount"] == 1


# ── 各班 ────────────────────────────────────────────────────────────────────


async def test_classes_report_matches_hand_computation_and_sql(
    client: AsyncClient, mint_token: MintTokenFn, world: World, session_factory: SessionFactory
) -> None:
    body = (await _get(client, mint_token, "/school/reports/classes")).json()
    rows = {row["name"]: row for row in body["items"]}
    assert set(rows) == {"七年级一班", "七年级二班", "七年级三班"}  # 没有外校的班

    a = rows["七年级一班"]
    assert a["classId"] == str(world.class_a)
    assert (a["studentCount"], a["assignmentCount"]) == (2, 2)
    assert (a["assignedCount"], a["submittedCount"], a["gradedCount"]) == (4, 3, 2)
    assert a["completionRate"] == 0.75
    assert a["averageRate"] == 0.66  # (23 + 10) / 50
    assert {b["label"]: b["count"] for b in a["distribution"]} == {
        "0-59": 1, "60-69": 0, "70-79": 0, "80-89": 0, "90-100": 1,
    }  # fmt: skip

    b = rows["七年级二班"]
    assert (b["studentCount"], b["assignmentCount"]) == (1, 2)
    assert (b["assignedCount"], b["submittedCount"], b["gradedCount"]) == (2, 2, 2)
    assert b["completionRate"] == 1.0
    assert b["averageRate"] == 0.7556  # (22 + 12) / 45 = 0.75555…
    assert {x["label"]: x["count"] for x in b["distribution"]} == {
        "0-59": 0, "60-69": 1, "70-79": 0, "80-89": 1, "90-100": 0,
    }  # fmt: skip

    c = rows["七年级三班"]  # 空班：没有数据 → null，不是 0
    assert (c["studentCount"], c["assignmentCount"], c["assignedCount"], c["gradedCount"]) == (0, 0, 0, 0)
    assert c["completionRate"] is None and c["averageRate"] is None
    assert sum(x["count"] for x in c["distribution"]) == 0

    # 独立 SQL：按班的 Σ得分 / Σ满分
    async with session_factory() as session:
        sql_rows = (
            await session.execute(
                text(
                    """
                    SELECT s.class_id,
                           SUM(MIN(MAX(sc.score, 0), ai.max_score)) AS earned
                    FROM submissions s
                    JOIN submission_scores sc ON sc.submission_id = s.id
                    JOIN assignment_items ai
                      ON ai.assignment_id = s.assignment_id AND ai.question_id = sc.question_id
                    WHERE s.tenant_id = :t AND s.status IN ('reviewed', 'published')
                    GROUP BY s.class_id
                    """
                ),
                {"t": world.tenant.hex},
            )
        ).all()
        max_rows = (
            await session.execute(
                text(
                    """
                    SELECT s.class_id, SUM(m.mx)
                    FROM submissions s
                    JOIN (SELECT assignment_id, SUM(max_score) AS mx FROM assignment_items
                          GROUP BY assignment_id) m ON m.assignment_id = s.assignment_id
                    WHERE s.tenant_id = :t AND s.status IN ('reviewed', 'published')
                    GROUP BY s.class_id
                    """
                ),
                {"t": world.tenant.hex},
            )
        ).all()
    maxima = {UUID(cls): Decimal(str(mx)) for cls, mx in max_rows}
    by_id = {row["classId"]: row for row in body["items"]}
    assert {UUID(cls) for cls, _ in sql_rows} == {world.class_a, world.class_b}
    for cls, earned in sql_rows:
        expected = round(Decimal(str(earned)) / maxima[UUID(cls)], 4)
        assert by_id[str(UUID(cls))]["averageRate"] == float(expected)


# ── 掌握热力 ────────────────────────────────────────────────────────────────


async def test_mastery_matrix_sparse_and_correct(
    client: AsyncClient, mint_token: MintTokenFn, world: World
) -> None:
    body = (await _get(client, mint_token, "/school/reports/mastery")).json()
    assert body["weakThreshold"] == 0.7
    # 列按全校合计正确率升序：几何 0.5429 < 概率 0.6 < 应用题 0.7 < 代数 0.8
    assert body["tags"] == ["几何", "概率", "应用题", "代数"]
    rows = {row["name"]: row for row in body["rows"]}
    assert set(rows) == {"七年级一班", "七年级二班", "七年级三班"}
    assert all([c["tag"] for c in row["cells"]] == body["tags"] for row in body["rows"])

    def rates(name: str) -> list[float | None]:
        return [c["rate"] for c in rows[name]["cells"]]

    # 一班：几何 5/10；概率 —（一班没有已评的 HW2）；应用题 13/20；代数 (10+5+8+5)/40 = 28/40
    assert rates("七年级一班") == [0.5, None, 0.65, 0.7]
    assert [c["weak"] for c in rows["七年级一班"]["cells"]] == [True, False, True, False]  # 0.7 不算薄弱
    # 二班：几何 (2+12)/25；概率 12/20；应用题 (10+12)/30；代数 (10+10)/20
    assert rates("七年级二班") == [0.56, 0.6, 0.7333, 1.0]
    # 三班：没有任何已评数据 → 全部 null（不是 0）
    assert rates("七年级三班") == [None, None, None, None]
    cell = rows["七年级一班"]["cells"][1]
    assert cell["earned"] == 0 and cell["maximum"] == 0 and cell["weak"] is False


async def test_mastery_class_filter_and_isolation(
    client: AsyncClient, mint_token: MintTokenFn, world: World
) -> None:
    body = (await _get(client, mint_token, "/school/reports/mastery", classId=str(world.class_b))).json()
    assert [row["name"] for row in body["rows"]] == ["七年级二班"]
    assert body["tags"] == ["几何", "概率", "应用题", "代数"]
    assert [c["rate"] for c in body["rows"][0]["cells"]] == [0.56, 0.6, 0.7333, 1.0]
    # 别校的班 / 不存在的班 → 404
    for class_id in (world.other_class, uuid4()):
        response = await _get(client, mint_token, "/school/reports/mastery", classId=str(class_id))
        assert response.status_code == 404, response.text
    assert (await _get(client, mint_token, "/school/reports/mastery", classId="nope")).status_code == 422


# ── 全校作业列表 ────────────────────────────────────────────────────────────


async def test_assignments_list_rows_and_filters(
    client: AsyncClient, mint_token: MintTokenFn, world: World
) -> None:
    response = await _get(client, mint_token, "/school/assignments")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["pagination"]["total"] == 2
    assert [row["title"] for row in body["items"]] == ["第二单元作业", "第一单元作业"]  # 新→旧
    hw2, hw1 = body["items"]
    assert hw1["id"] == str(world.hw1) and hw2["id"] == str(world.hw2)
    assert hw1["teacher"] == {"id": str(world.t1), "name": "示例教师"}
    assert hw2["teacher"]["name"] == "示例教师二"
    assert [c["name"] for c in hw1["classes"]] == ["七年级一班", "七年级二班"]
    assert (hw1["assignedCount"], hw1["submittedCount"], hw1["gradedCount"], hw1["completionRate"]) == (
        3,
        3,
        3,
        1.0,
    )
    assert (hw2["assignedCount"], hw2["submittedCount"], hw2["gradedCount"]) == (3, 2, 1)
    assert hw2["completionRate"] == 0.6667
    assert hw1["status"] == "active" and hw1["dueAt"] is None
    assert "外校作业" not in {row["title"] for row in body["items"]}

    def titles(payload: dict[str, Any]) -> list[str]:
        return [row["title"] for row in payload["items"]]

    by_teacher = (await _get(client, mint_token, "/school/assignments", teacherId=str(world.t1))).json()
    assert titles(by_teacher) == ["第一单元作业"] and by_teacher["pagination"]["total"] == 1
    by_class = (await _get(client, mint_token, "/school/assignments", classId=str(world.class_b))).json()
    assert by_class["pagination"]["total"] == 2
    empty_class = (await _get(client, mint_token, "/school/assignments", classId=str(world.class_c))).json()
    assert empty_class["items"] == [] and empty_class["pagination"]["total"] == 0
    foreign_class = (
        await _get(client, mint_token, "/school/assignments", classId=str(world.other_class))
    ).json()
    assert foreign_class["items"] == []  # 别校的班在本校下永远没有作业
    since = (await _get(client, mint_token, "/school/assignments", since="2026-09-10T00:00:00Z")).json()
    assert titles(since) == ["第二单元作业"]
    until = (await _get(client, mint_token, "/school/assignments", until="2026-09-10T00:00:00Z")).json()
    assert titles(until) == ["第一单元作业"]
    paged = (await _get(client, mint_token, "/school/assignments", pageSize=1, page=2)).json()
    assert titles(paged) == ["第一单元作业"]
    assert paged["pagination"] == {"page": 2, "pageSize": 1, "total": 2, "pageCount": 2}
    bad = await _get(client, mint_token, "/school/assignments", pageSize=1000)
    assert bad.status_code == 422 and bad.json()["code"] == "validation_failed"


# ── 教师使用情况 ────────────────────────────────────────────────────────────


@pytest.fixture
async def teacher_data(session_factory: SessionFactory, world: World, seeded_teacher: SeededTeacher) -> None:
    home, t1, t2 = world.tenant, world.t1, world.t2
    async with session_factory() as session:

        def doc(
            name: str,
            owner: UUID,
            created: datetime,
            *,
            status: DocumentStatus = DocumentStatus.COMPLETE,
            mime: str = "application/pdf",
        ) -> Document:
            return Document(
                tenant_id=home,
                name=name,
                mime_type=mime,
                page_count=1,
                status=status,
                created_by=owner,
                created_at=created,
            )

        d1 = doc("卷一", t1, utc(9, 5))
        d2 = doc("卷二", t1, utc(9, 20))
        d3 = doc("变式合成", t1, utc(9, 5), mime=GENERATED_DOCUMENT_MIME)
        d4 = doc("卷四", t2, utc(9, 6))
        d5 = doc("卷五（未完成）", t1, utc(9, 5), status=DocumentStatus.REVIEWING)
        session.add_all([d1, d2, d3, d4, d5])
        await session.flush()
        sections = {}
        for d in (d1, d2, d3, d4, d5):
            sec = DocumentSection(tenant_id=home, document_id=d.id, ordinal=1, label="节")
            session.add(sec)
            sections[d.id] = sec
        await session.flush()

        def question(number: str, d: Document, created: datetime, *, by: UUID | None = None,
                     status: QuestionStatus = QuestionStatus.APPROVED) -> Question:  # fmt: skip
            return Question(
                tenant_id=home, document_id=d.id, section_id=sections[d.id].id, number=number,
                type=QuestionType.SINGLE, stem=f"题 {number}", page_number=1, bbox=_bbox(), status=status,
                created_by=by, created_at=created,
            )  # fmt: skip

        qa = question("1", d1, utc(9, 5))  # 有效创建者 = 文档上传者 t1
        qb = question("2", d1, utc(9, 5), by=t2)  # 显式创建者 t2（在 t1 的文档里）
        qc = question("3", d2, utc(9, 20))  # t1，晚于 09-10
        qd = question("4", d1, utc(9, 5), status=QuestionStatus.PENDING)  # 未入库
        qe = question("5", d1, utc(9, 5))  # 合并组主版本，t1
        qf = question("6", d1, utc(9, 5))  # 合并组非主版本：不是卡片
        qg = question("7", d4, utc(9, 6))  # t2
        qh = question("8", d5, utc(9, 5))  # 文档未 complete：不在题库
        qi = question("9", d3, utc(9, 5))  # 变式合成文档里的题：在题库，t1
        session.add_all([qa, qb, qc, qd, qe, qf, qg, qh, qi])
        await session.flush()
        group = QuestionMergeGroup(tenant_id=home, owner_id=t1, fingerprint="f" * 64, main_question_id=qe.id)
        session.add(group)
        await session.flush()
        qe.merge_group_id = group.id
        qf.merge_group_id = group.id

        for title, owner, created in (
            ("卷1", t1, utc(9, 2)),
            ("卷2", t1, utc(9, 20)),
            ("卷3", t2, utc(9, 6)),
        ):
            session.add(Paper(tenant_id=home, title=title, created_by=owner, created_at=created))
        for cost, created in (("0.5", utc(9, 5)), ("0.25", utc(9, 20)), (None, utc(9, 5))):
            session.add(_usage(home, t1, cost, created))
        await session.commit()


async def test_teachers_report_counts_match_manual_sampling(
    client: AsyncClient, mint_token: MintTokenFn, world: World, teacher_data: None
) -> None:
    body = (await _get(client, mint_token, "/school/reports/teachers")).json()
    rows = {row["name"]: row for row in body["items"]}
    # 只列本校教师与校管；学生、外校教师都不出现
    assert set(rows) == {"示例教师", "示例教师二", "示例校管"}
    t1, t2, admin = rows["示例教师"], rows["示例教师二"], rows["示例校管"]
    assert t1["userId"] == str(world.t1) and t1["role"] == "teacher" and admin["role"] == "school_admin"
    # t1：上传 卷一/卷二/卷五 = 3（合成文档不算）；
    #      入库卡片 qa qc qe qi = 4（qd 待审、qf 非主、qh 文档未完成不算）；
    #      组卷 2；布置 1（HW1）；模型调用 3，花费 0.5 + 0.25（无单价那条不计）
    assert (t1["uploadCount"], t1["bankedQuestionCount"], t1["paperCount"], t1["assignmentCount"]) == (
        3,
        4,
        2,
        1,
    )
    assert (t1["modelCallCount"], t1["modelCostCny"]) == (3, 0.75)
    # t2：上传 卷四 = 1；入库 qb（显式创建者）+ qg = 2；组卷 1；布置 1（HW2）；没有调用 → 花费 null
    assert (t2["uploadCount"], t2["bankedQuestionCount"], t2["paperCount"], t2["assignmentCount"]) == (
        1,
        2,
        1,
        1,
    )
    assert (t2["modelCallCount"], t2["modelCostCny"]) == (0, None)
    assert (
        admin["uploadCount"],
        admin["bankedQuestionCount"],
        admin["paperCount"],
        admin["assignmentCount"],
    ) == (0, 0, 0, 0)
    assert "外校教师" not in rows


async def test_teachers_report_matches_independent_sql(
    client: AsyncClient,
    mint_token: MintTokenFn,
    world: World,
    teacher_data: None,
    session_factory: SessionFactory,
) -> None:
    body = (await _get(client, mint_token, "/school/reports/teachers")).json()
    rows = {row["userId"]: row for row in body["items"]}
    async with session_factory() as session:

        async def scalar(sql: str, user: UUID) -> Any:
            params = {"t": world.tenant.hex, "u": user.hex, "m": GENERATED_DOCUMENT_MIME}
            return (await session.execute(text(sql), params)).scalar_one()

        for user in (world.t1, world.t2):
            row = rows[str(user)]
            assert row["uploadCount"] == await scalar(
                "SELECT COUNT(*) FROM documents WHERE tenant_id=:t AND created_by=:u AND mime_type <> :m",
                user,
            )
            assert row["paperCount"] == await scalar(
                "SELECT COUNT(*) FROM papers WHERE tenant_id=:t AND created_by=:u", user
            )
            assert row["assignmentCount"] == await scalar(
                "SELECT COUNT(*) FROM assignments WHERE tenant_id=:t AND created_by=:u", user
            )
            assert row["modelCallCount"] == await scalar(
                "SELECT COUNT(*) FROM usage_records WHERE tenant_id=:t AND user_id=:u", user
            )
            assert row["bankedQuestionCount"] == await scalar(
                """
                SELECT COUNT(*) FROM questions q JOIN documents d ON d.id = q.document_id
                WHERE q.tenant_id=:t AND q.status='approved' AND d.status='complete'
                  AND COALESCE(q.created_by, d.created_by) = :u
                  AND (q.merge_group_id IS NULL
                       OR q.id = (SELECT main_question_id FROM question_merge_groups g
                                  WHERE g.id = q.merge_group_id))
                """,
                user,
            )


async def test_teachers_report_date_filters(
    client: AsyncClient, mint_token: MintTokenFn, world: World, teacher_data: None
) -> None:
    def index(body: dict[str, Any]) -> dict[str, dict[str, Any]]:
        return {row["name"]: row for row in body["items"]}

    early = index(
        (await _get(client, mint_token, "/school/reports/teachers", until="2026-09-10T00:00:00Z")).json()
    )
    # t1 到 09-10：上传 卷一/卷五 = 2；入库 qa qe qi = 3；组卷 卷1 = 1；布置 HW1 = 1；调用 2 花费 0.5
    t1 = early["示例教师"]
    assert (t1["uploadCount"], t1["bankedQuestionCount"], t1["paperCount"], t1["assignmentCount"]) == (
        2,
        3,
        1,
        1,
    )
    assert (t1["modelCallCount"], t1["modelCostCny"]) == (2, 0.5)
    assert early["示例教师二"]["assignmentCount"] == 0  # HW2 是 09-15

    late = index(
        (await _get(client, mint_token, "/school/reports/teachers", since="2026-09-10T00:00:00Z")).json()
    )
    t1 = late["示例教师"]
    assert (t1["uploadCount"], t1["bankedQuestionCount"], t1["paperCount"], t1["assignmentCount"]) == (
        1,
        1,
        1,
        0,
    )
    assert (t1["modelCallCount"], t1["modelCostCny"]) == (1, 0.25)
    assert late["示例教师二"]["assignmentCount"] == 1


# ── 权限、隔离、空校 ────────────────────────────────────────────────────────


_PATHS = (
    "/school/assignments",
    "/school/reports/overview",
    "/school/reports/classes",
    "/school/reports/mastery",
    "/school/reports/teachers",
)


@pytest.mark.parametrize("path", _PATHS)
async def test_teacher_and_student_get_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    world: World,
    seeded_student: SeededStudent,
    path: str,
) -> None:
    teacher = await client.get(path, headers=auth(mint_token()))  # u-teacher-demo
    assert teacher.status_code == 404, teacher.text
    second = await client.get(path, headers=auth(mint_token(sub="u-teacher-second-demo")))
    assert second.status_code == 404
    student = await client.get(path, headers=auth(seeded_student.token))
    assert student.status_code == 404
    anonymous = await client.get(path)
    assert anonymous.status_code == 401


async def test_other_school_admin_sees_only_own_data(
    client: AsyncClient, mint_token: MintTokenFn, world: World, session_factory: SessionFactory
) -> None:
    async with session_factory() as session:
        admin = User(
            casdoor_id="u-other-admin", email="oa@example.com", display_name="外校校管",
            pool=UserPool.BIZ, status=UserStatus.ACTIVE,
        )  # fmt: skip
        session.add(admin)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=world.other_tenant, user_id=admin.id, role=MembershipRole.SCHOOL_ADMIN,
                status=MembershipStatus.ACTIVE,
            )
        )  # fmt: skip
        await session.commit()
    headers = auth(mint_token(sub="u-other-admin"))
    overview = (await client.get("/school/reports/overview", headers=headers)).json()
    # 外校：1 份作业、1 份提交、已评、1/10 = 10%
    assert (overview["assignmentCount"], overview["assignedCount"], overview["gradedCount"]) == (1, 1, 1)
    assert overview["averageRate"] == 0.1
    assert [t["tag"] for t in overview["weakTags"]] == ["外校标签"]
    listing = (await client.get("/school/assignments", headers=headers)).json()
    assert [row["title"] for row in listing["items"]] == ["外校作业"]
    classes = (await client.get("/school/reports/classes", headers=headers)).json()
    assert [row["name"] for row in classes["items"]] == ["外校一班"]
    # 本校的班对外校管理员是 404
    response = await client.get(
        "/school/reports/mastery", params={"classId": str(world.class_a)}, headers=headers
    )
    assert response.status_code == 404
    teachers = (await client.get("/school/reports/teachers", headers=headers)).json()
    assert {row["name"] for row in teachers["items"]} == {"外校教师", "外校校管"}


async def test_empty_school_returns_nulls_not_errors(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    async with session_factory() as session:
        tenant = Tenant(name="空校", kind=TenantKind.SCHOOL, status=TenantStatus.ACTIVE)
        session.add(tenant)
        await session.flush()
        admin = User(
            casdoor_id="u-empty-admin", email="ea@example.com", display_name="空校校管",
            pool=UserPool.BIZ, status=UserStatus.ACTIVE,
        )  # fmt: skip
        session.add(admin)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=tenant.id, user_id=admin.id, role=MembershipRole.SCHOOL_ADMIN,
                status=MembershipStatus.ACTIVE,
            )
        )  # fmt: skip
        await session.commit()
    headers = auth(mint_token(sub="u-empty-admin"))

    overview = await client.get("/school/reports/overview", headers=headers)
    assert overview.status_code == 200, overview.text
    body = overview.json()
    assert body["assignmentCount"] == 0 and body["assignedCount"] == 0
    assert body["completionRate"] is None and body["averageRate"] is None
    assert body["weakTags"] == []
    assert [b["count"] for b in body["distribution"]] == [0, 0, 0, 0, 0]

    assert (await client.get("/school/reports/classes", headers=headers)).json() == {"items": []}
    mastery = (await client.get("/school/reports/mastery", headers=headers)).json()
    assert mastery == {"weakThreshold": 0.7, "tags": [], "rows": []}
    teachers = (await client.get("/school/reports/teachers", headers=headers)).json()
    assert [row["name"] for row in teachers["items"]] == ["空校校管"]
    assert teachers["items"][0]["modelCostCny"] is None
    listing = (await client.get("/school/assignments", headers=headers)).json()
    assert listing["items"] == [] and listing["pagination"]["total"] == 0
