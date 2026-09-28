"""``jianti_domains.teaching.analytics``（docs/plan/13 Task 2 Step 1）。

算法照旧 ``lib/assignment-analytics.ts:9-44`` 手算对齐（只读参考，不 import；见该文件顶部
``calculateAssignmentAnalytics``）。主场景是一个 3 生 × 4 题 × 2 标签的例子，期望值在每个
断言旁用注释写出加总过程；非终止小数（如 25/30）用与实现相同的 ``Decimal`` 除法算出期望值
——因为十进制没有精确的有限小数表示，手写字面量反而会和实现的舍入不一致，这里的「手算」
体现在写清楚被除数/除数是怎么来的，不是把商也手敲出来。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import uuid4

from jianti_domains.teaching.analytics import (
    WEAK_RATE_THRESHOLD,
    ReportItem,
    ScoredSubmission,
    build_report,
)

# ── 3 生 × 4 题 × 2 标签的主场景 ───────────────────────────────────────────
#
# q1 max=10 tags=(代数,)            q2 max=10 tags=(代数, 应用题)
# q3 max=5  tags=(几何,)            q4 max=5  tags=(几何, 应用题)
#
# 李四：q1=10 q2=10 q3=5 q4=5 → 恰好满分，earned=30 maximum=30
# 王五：q1=10 q2=12(超 q2 的 max=10，夹到 10) q3=5 q4 缺考（没有这一题的分数行，按 0 算）
#       → earned = 10 + 10 + 5 + 0 = 25 maximum=30
# 张三：q1=5 q2=5 q3=0 q4=0（全部明确交了但答错/漏答）→ earned=10 maximum=30

Q1, Q2, Q3, Q4 = uuid4(), uuid4(), uuid4(), uuid4()
LI, WANG, ZHANG = uuid4(), uuid4(), uuid4()

ITEMS = [
    ReportItem(question_id=Q1, position=1, max_score=Decimal("10"), tags=("代数",)),
    ReportItem(question_id=Q2, position=2, max_score=Decimal("10"), tags=("代数", "应用题")),
    ReportItem(question_id=Q3, position=3, max_score=Decimal("5"), tags=("几何",)),
    ReportItem(question_id=Q4, position=4, max_score=Decimal("5"), tags=("几何", "应用题")),
]

SUBMISSIONS = [
    ScoredSubmission(
        student_id=LI,
        student_name="李四",
        scores={Q1: Decimal("10"), Q2: Decimal("10"), Q3: Decimal("5"), Q4: Decimal("5")},
    ),
    ScoredSubmission(
        student_id=WANG,
        student_name="王五",
        scores={Q1: Decimal("10"), Q2: Decimal("12"), Q3: Decimal("5")},  # 没有 Q4
    ),
    ScoredSubmission(
        student_id=ZHANG,
        student_name="张三",
        scores={Q1: Decimal("5"), Q2: Decimal("5"), Q3: Decimal("0"), Q4: Decimal("0")},
    ),
]


def test_build_report_assigned_and_graded_counts() -> None:
    report = build_report(ITEMS, SUBMISSIONS, assigned_count=5)
    assert report.assigned_count == 5  # 传入的原始值，不由 submissions 推导
    assert report.graded_count == 3  # len(submissions)


def test_build_report_students_earned_maximum_rate_and_order() -> None:
    report = build_report(ITEMS, SUBMISSIONS, assigned_count=5)
    by_id = {row.student_id: row for row in report.students}

    li = by_id[LI]
    assert li.earned == Decimal("30")  # 10+10+5+5
    assert li.maximum == Decimal("30")  # 10+10+5+5
    assert li.rate == Decimal("30") / Decimal("30")

    wang = by_id[WANG]
    assert wang.earned == Decimal("25")  # 10 + min(10,12) + 5 + 0
    assert wang.maximum == Decimal("30")
    assert wang.rate == Decimal("25") / Decimal("30")

    zhang = by_id[ZHANG]
    assert zhang.earned == Decimal("10")  # 5+5+0+0
    assert zhang.maximum == Decimal("30")
    assert zhang.rate == Decimal("10") / Decimal("30")

    # 得分降序：李四(30) > 王五(25) > 张三(10)。
    assert [row.student_id for row in report.students] == [LI, WANG, ZHANG]


def test_build_report_questions_earned_maximum_rate() -> None:
    report = build_report(ITEMS, SUBMISSIONS, assigned_count=5)
    by_id = {row.question_id: row for row in report.questions}

    # q1：10(李) + 10(王) + 5(张) = 25，满分 10×3=30
    assert by_id[Q1].earned == Decimal("25")
    assert by_id[Q1].maximum == Decimal("30")
    assert by_id[Q1].rate == Decimal("25") / Decimal("30")

    # q2：10(李) + min(10,12)=10(王) + 5(张) = 25，满分 30
    assert by_id[Q2].earned == Decimal("25")
    assert by_id[Q2].maximum == Decimal("30")

    # q3：5(李) + 5(王) + 0(张) = 10，满分 5×3=15
    assert by_id[Q3].earned == Decimal("10")
    assert by_id[Q3].maximum == Decimal("15")
    assert by_id[Q3].rate == Decimal("10") / Decimal("15")  # ≈0.667，< 0.7 薄弱

    # q4：5(李) + 0(王，缺考按 0) + 0(张) = 5，满分 15
    assert by_id[Q4].earned == Decimal("5")
    assert by_id[Q4].maximum == Decimal("15")
    assert by_id[Q4].rate == Decimal("5") / Decimal("15")  # =1/3，薄弱

    # 题目顺序照 items 原样，不重排。
    assert [row.question_id for row in report.questions] == [Q1, Q2, Q3, Q4]


def test_build_report_tags_earned_maximum_rate_sorted_by_rate_then_name() -> None:
    report = build_report(ITEMS, SUBMISSIONS, assigned_count=5)
    by_tag = {row.tag: row for row in report.tags}

    # 代数 = q1 + q2：earned 25+25=50，满分 30+30=60
    assert by_tag["代数"].earned == Decimal("50")
    assert by_tag["代数"].maximum == Decimal("60")
    assert by_tag["代数"].rate == Decimal("50") / Decimal("60")

    # 应用题 = q2 + q4：earned 25+5=30，满分 30+15=45
    assert by_tag["应用题"].earned == Decimal("30")
    assert by_tag["应用题"].maximum == Decimal("45")
    assert by_tag["应用题"].rate == Decimal("30") / Decimal("45")

    # 几何 = q3 + q4：earned 10+5=15，满分 15+15=30 → rate 0.5，全场最低
    assert by_tag["几何"].earned == Decimal("15")
    assert by_tag["几何"].maximum == Decimal("30")
    assert by_tag["几何"].rate == Decimal("0.5")

    # 按正确率升序：几何(0.5) < 应用题(2/3) < 代数(5/6)
    assert [row.tag for row in report.tags] == ["几何", "应用题", "代数"]


def test_build_report_class_average_rate() -> None:
    report = build_report(ITEMS, SUBMISSIONS, assigned_count=5)
    # classEarned = 30+25+10 = 65，classMaximum = 30×3 = 90
    assert report.class_average_rate == Decimal("65") / Decimal("90")


def test_build_report_weak_question_ids_uses_actual_rates() -> None:
    report = build_report(ITEMS, SUBMISSIONS, assigned_count=5)
    # q1 (0.833)、q2 (0.833) ≥ 0.7；q3 (0.667)、q4 (0.333) < 0.7。
    assert set(report.weak_question_ids) == {Q3, Q4}


# ── 薄弱题阈值边界：rate == 0.7 不算薄弱、0.6999 算 ─────────────────────────


def test_build_report_weak_threshold_exact_0_7_is_not_weak() -> None:
    assert WEAK_RATE_THRESHOLD == Decimal("0.7")
    item = ReportItem(question_id=uuid4(), position=1, max_score=Decimal("10"), tags=())
    # 两份提交各得 7 分：earned=14，maximum=10×2=20，14/20 恰好 = 0.7。
    submissions = [
        ScoredSubmission(student_id=uuid4(), student_name="甲", scores={item.question_id: Decimal("7")}),
        ScoredSubmission(student_id=uuid4(), student_name="乙", scores={item.question_id: Decimal("7")}),
    ]
    report = build_report([item], submissions, assigned_count=2)
    assert report.questions[0].rate == Decimal("0.7")
    assert report.weak_question_ids == ()


def test_build_report_weak_threshold_just_below_0_7_is_weak() -> None:
    item = ReportItem(question_id=uuid4(), position=1, max_score=Decimal("10000"), tags=())
    # 一份提交得 6999 分，满分 10000：6999/10000 = 0.6999 < 0.7。
    submissions = [
        ScoredSubmission(student_id=uuid4(), student_name="甲", scores={item.question_id: Decimal("6999")}),
    ]
    report = build_report([item], submissions, assigned_count=1)
    assert report.questions[0].rate == Decimal("0.6999")
    assert report.weak_question_ids == (item.question_id,)


# ── 其余边界 ───────────────────────────────────────────────────────────


def test_build_report_no_graded_submissions_has_none_average() -> None:
    report = build_report(ITEMS, [], assigned_count=5)
    assert report.graded_count == 0
    assert report.class_average_rate is None
    assert report.students == ()


def test_build_report_clamps_score_above_max_and_missing_defaults_to_zero() -> None:
    """王五的 q2=12 被夹到 max=10、缺考的 q4 按 0 算——已在主场景里覆盖，这里单独抽出验证最小场景。"""
    item = ReportItem(question_id=uuid4(), position=1, max_score=Decimal("10"), tags=())
    submissions = [
        ScoredSubmission(student_id=uuid4(), student_name="甲", scores={item.question_id: Decimal("15")}),
        ScoredSubmission(student_id=uuid4(), student_name="乙", scores={}),  # 缺考
    ]
    report = build_report([item], submissions, assigned_count=2)
    assert report.questions[0].earned == Decimal("10")  # min(10,15) + 0
    students_by_earned = sorted(report.students, key=lambda r: -r.earned)
    assert students_by_earned[0].earned == Decimal("10")
    assert students_by_earned[1].earned == Decimal("0")


# ── 没有已评数据的题 / 标签：rate = None、不算薄弱（终审 B-I3 / C-I5）──────────


def test_no_graded_submissions_gives_null_rates_and_no_weak_questions() -> None:
    """还没有任何已评提交：每题每标签都「没法算」，``rate`` 为 ``None``，一道都不进 ``weak_question_ids``——
    否则新布置的作业每道题都被标成薄弱（前端红圈满屏）。
    """
    report = build_report(ITEMS, [], assigned_count=5)
    assert [row.rate for row in report.questions] == [None, None, None, None]
    assert [row.maximum for row in report.questions] == [Decimal("0")] * 4
    assert {row.tag: row.rate for row in report.tags} == {"代数": None, "应用题": None, "几何": None}
    assert report.weak_question_ids == ()


def test_questions_without_data_are_null_while_the_rest_are_rated() -> None:
    """部分题有数据、部分没有（0 分题：满分 0，已评提交再多也没有可算的分母）：有数据的照常算、照常判薄弱，
    没数据的 ``None`` 不判薄弱；只挂在没数据的题上的标签也是 ``None``、排在有数据的标签之后。
    """
    rated = ReportItem(question_id=uuid4(), position=1, max_score=Decimal("10"), tags=("函数",))
    unrated = ReportItem(question_id=uuid4(), position=2, max_score=Decimal("0"), tags=("附加",))
    submissions = [
        ScoredSubmission(student_id=uuid4(), student_name="甲", scores={rated.question_id: Decimal("3")}),
    ]
    report = build_report([rated, unrated], submissions, assigned_count=1)
    by_id = {row.question_id: row for row in report.questions}
    assert by_id[rated.question_id].rate == Decimal("0.3")
    assert by_id[unrated.question_id].rate is None
    assert report.weak_question_ids == (rated.question_id,)
    assert [(row.tag, row.rate) for row in report.tags] == [("函数", Decimal("0.3")), ("附加", None)]
