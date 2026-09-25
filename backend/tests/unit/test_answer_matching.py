"""``jianti_domains.ingestion.answer_matching`` 的单元测试。

每条断言都指向 brief（``.superpowers/sdd/10-任务清单/task-5a-brief.md``）「规则」一节里的某一条
编号规则；没有构造不出来的用例，也没有只走过场的断言。规则 → 测试的映射：

- 规则 1（题号归一化）：``test_normalize_answer_number``
- 规则 2（按节匹配、不串号）：``test_*section*`` / ``test_cross_section_*`` / ``test_duplicate_*``
- 规则 3（不分 status，去掉 approved 门槛）：``test_no_approved_gate_*``
- 规则 4（四类分区、稳定顺序）：``test_four_partitions_*`` / ``test_missing_numbers_*`` /
  ``test_output_order_*`` / ``test_empty_number_extraction_is_dropped``
- 规则 5（写不写）：``test_decide_answer_write``
- 规则 6（置信度 clamp + NaN）：``test_confidence_is_clamped`` / ``test_low_confidence_*``

规格 §2.6 的五个硬伤里，本模块负责修掉的四条——#2（精确相等 → 归一化 + 按节）、#1（approved
门槛）、#3（默认填空、approved 保护）、#5（未匹配不静默丢弃）——各自都有能失败的断言。#4
（答案 PDF 落盘）是存储/迁移层的事，与这个纯模块无关，不在此文件。
"""

from __future__ import annotations

from typing import cast
from uuid import UUID, uuid4

import pytest

from jianti_domains.enums import QuestionStatus
from jianti_domains.ingestion.answer_matching import (
    LOW_CONFIDENCE_THRESHOLD,
    ExtractedAnswer,
    TargetQuestion,
    decide_answer_write,
    match_answers,
    normalize_answer_number,
)


def _target(
    number: str,
    *,
    section_id: UUID,
    answer: str = "",
    status: QuestionStatus = QuestionStatus.PENDING,
) -> TargetQuestion:
    return TargetQuestion(
        question_id=uuid4(),
        section_id=section_id,
        number=number,
        answer=answer,
        status=status,
    )


def _extracted(
    number: str,
    *,
    answer: str = "答案",
    analysis: str = "",
    confidence: object = 0.9,
    section: str | None = None,
) -> ExtractedAnswer:
    # confidence 在冻结接口里声明为 float，但规则 6 要求把 None / 非数字字符串这类「模型给不出
    # 合法数字」的非法值也挡成 0.0。用 cast 把非法值塞进冻结类型，测的正是那条防御本身。
    return ExtractedAnswer(
        number=number,
        answer=answer,
        analysis=analysis,
        confidence=cast("float", confidence),
        section=section,
    )


# --------------------------------------------------------------------------------------
# 规则 1 — 题号归一化（硬伤 #2 的一半）
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("1", "1"),
        ("01", "1"),  # 前导零——旧实现 String(number).trim() 精确相等时匹配不上
        ("0012", "12"),
        (" 01 ", "1"),  # 首尾空白 + 前导零
        ("０１", "1"),  # 全角数字
        ("１２", "12"),
        ("0", "0"),  # 全零：去前导零后为空，退回 "0"（不产生与空串混淆的结果）
        ("5-1", "5-1"),  # 非法题号原样返回，匹配层不试图修好它
        ("１-２", "1-2"),  # 全角数字照转，非法结构照旧原样
        ("1.0", "1.0"),
        ("", ""),
        ("   ", ""),
        ("　", ""),  # 全角空格也是纯空白
    ],
)
def test_normalize_answer_number(raw: str, expected: str) -> None:
    assert normalize_answer_number(raw) == expected


# --------------------------------------------------------------------------------------
# 规则 2 — 按节匹配、不串号（硬伤 #2 的另一半）
# --------------------------------------------------------------------------------------


def test_unique_number_without_section_hint_matches() -> None:
    """无节信息 + 全卷恰好一个候选 → 命中；并回显目标原题号与节 id。"""
    section = uuid4()
    question = _target("3", section_id=section)
    result = match_answers(questions=[question], extracted=[_extracted("03")])
    assert len(result.matches) == 1
    match = result.matches[0]
    assert match.question_id == question.question_id
    assert match.section_id == section
    assert match.number == "3"  # 目标原题号，不是抽取的 "03"
    assert result.unknown_numbers == ()


def test_cross_section_duplicate_number_without_hint_is_unknown() -> None:
    """同一题号出现在两个节且无节信息 → 绝不猜，进 unknown_numbers（硬伤 #5 的人工绑定场景）。"""
    question_a = _target("1", section_id=uuid4())
    question_b = _target("1", section_id=uuid4())
    result = match_answers(questions=[question_a, question_b], extracted=[_extracted("1")])
    assert result.matches == ()
    assert result.unknown_numbers == ("1",)


def test_section_hint_scopes_to_that_section_without_crossing() -> None:
    """带节信息 → 只在该节内匹配，另一节的同号题不被串到。"""
    section_a, section_b = uuid4(), uuid4()
    question_a = _target("1", section_id=section_a)
    question_b = _target("1", section_id=section_b)
    result = match_answers(
        questions=[question_a, question_b],
        extracted=[_extracted("1", section=str(section_b))],
    )
    assert [match.question_id for match in result.matches] == [question_b.question_id]
    assert result.matches[0].section_id == section_b
    assert result.unknown_numbers == ()  # A 节的 1 没有被误配


def test_section_hint_that_matches_no_section_is_unknown() -> None:
    """节信息对不上任何节 → 不退回全卷猜，进 unknown_numbers。"""
    question = _target("1", section_id=uuid4())
    result = match_answers(
        questions=[question],
        extracted=[_extracted("1", section="第三节")],
    )
    assert result.matches == ()
    assert result.unknown_numbers == ("1",)


def test_blank_section_hint_is_treated_as_no_hint() -> None:
    """纯空白节名与 None 同义（模型没看出节标题）——全卷唯一候选仍可命中。"""
    question = _target("2", section_id=uuid4())
    result = match_answers(
        questions=[question],
        extracted=[_extracted("2", section="   ")],
    )
    assert [match.question_id for match in result.matches] == [question.question_id]


def test_duplicate_number_within_one_section_is_unknown() -> None:
    """同一节内重复题号（数据异常）→ 不猜，进 unknown_numbers。归一化在去重前生效。"""
    section = uuid4()
    first = _target("4", section_id=section)
    second = _target("04", section_id=section)  # 归一化后也是 "4"
    result = match_answers(
        questions=[first, second],
        extracted=[_extracted("4", section=str(section))],
    )
    assert result.matches == ()
    assert result.unknown_numbers == ("4",)


# --------------------------------------------------------------------------------------
# 规则 3 — 不分 status（硬伤 #1：去掉「必须先有 approved」的硬门槛）
# --------------------------------------------------------------------------------------


def test_no_approved_gate_pending_and_needs_attention_still_match() -> None:
    """pending / needs_attention 照常参与匹配——旧的「无 approved 则 409」门槛不存在。"""
    section = uuid4()
    questions = [
        _target("1", section_id=section, status=QuestionStatus.PENDING),
        _target("2", section_id=section, status=QuestionStatus.NEEDS_ATTENTION),
        _target("3", section_id=section, status=QuestionStatus.APPROVED),
    ]
    result = match_answers(
        questions=questions,
        extracted=[_extracted("1"), _extracted("2"), _extracted("3")],
    )
    assert [match.number for match in result.matches] == ["1", "2", "3"]
    assert result.unknown_numbers == ()


# --------------------------------------------------------------------------------------
# 规则 4 — 四类分区（验收 52）
# --------------------------------------------------------------------------------------


def test_four_partitions_are_consistent() -> None:
    """命中 / 低置信 / 未匹配 / 仍缺 四类同时出现时的形状。"""
    section = uuid4()
    answered = _target("1", section_id=section, answer="旧答案")
    blank = _target("2", section_id=section, answer="")
    result = match_answers(
        questions=[answered, blank],
        extracted=[_extracted("1"), _extracted("2", confidence=0.5), _extracted("9")],
    )
    assert [match.number for match in result.matches] == ["1", "2"]
    assert result.low_confidence_numbers == ("2",)
    assert result.unknown_numbers == ("9",)
    assert result.missing_numbers == ()  # 两道题都拿到了匹配


def test_missing_numbers_only_counts_unanswered_and_unmatched() -> None:
    """missing_numbers 只统计「现有答案为空」**且**「没有拿到匹配」的题号。"""
    section = uuid4()
    still_missing = _target("1", section_id=section, answer="")
    already_answered = _target("2", section_id=section, answer="已有答案")
    matched = _target("3", section_id=section, answer="")
    result = match_answers(
        questions=[still_missing, already_answered, matched],
        extracted=[_extracted("3")],
    )
    assert result.missing_numbers == ("1",)
    assert [match.number for match in result.matches] == ["3"]


def test_output_order_follows_input_order() -> None:
    """matches 按 extracted 输入顺序；unknown 去重后仍按首次出现顺序。"""
    section = uuid4()
    questions = [_target("1", section_id=section), _target("2", section_id=section)]
    result = match_answers(
        questions=questions,
        extracted=[
            _extracted("2"),
            _extracted("8"),
            _extracted("1"),
            _extracted("8"),  # 重复的未匹配项只出现一次
            _extracted("7"),
        ],
    )
    assert [match.number for match in result.matches] == ["2", "1"]
    assert result.unknown_numbers == ("8", "7")


def test_empty_number_extraction_is_dropped_not_unknown() -> None:
    """归一化后为空的抽取项根本不构成题号，不进 unknown（避免把空串塞给人工绑定）。"""
    section = uuid4()
    question = _target("1", section_id=section)
    result = match_answers(
        questions=[question],
        extracted=[_extracted("   "), _extracted("1")],
    )
    assert result.unknown_numbers == ()
    assert [match.number for match in result.matches] == ["1"]


# --------------------------------------------------------------------------------------
# 规则 5 — 写不写（硬伤 #3 + 规格「绝不覆盖已 approved 题目的现有答案」）
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("existing_answer", "existing_status", "overwrite", "expected"),
    [
        # 现有答案为空 → 写，无论 overwrite
        ("", QuestionStatus.PENDING, False, True),
        ("", QuestionStatus.PENDING, True, True),
        ("", QuestionStatus.APPROVED, False, True),  # 空答案优先于 approved 保护
        ("", QuestionStatus.APPROVED, True, True),
        ("   ", QuestionStatus.NEEDS_ATTENTION, False, True),  # 纯空白算空
        # 非空 + approved → 绝不写，无论 overwrite
        ("旧答案", QuestionStatus.APPROVED, False, False),
        ("旧答案", QuestionStatus.APPROVED, True, False),
        # 非空 + 非 approved → overwrite 为真才写
        ("旧答案", QuestionStatus.PENDING, False, False),
        ("旧答案", QuestionStatus.PENDING, True, True),
        ("旧答案", QuestionStatus.NEEDS_ATTENTION, False, False),
        ("旧答案", QuestionStatus.NEEDS_ATTENTION, True, True),
    ],
)
def test_decide_answer_write(
    existing_answer: str,
    existing_status: QuestionStatus,
    overwrite: bool,
    expected: bool,
) -> None:
    assert (
        decide_answer_write(
            existing_answer=existing_answer,
            existing_status=existing_status,
            overwrite=overwrite,
        )
        is expected
    )


# --------------------------------------------------------------------------------------
# 规则 6 — 置信度 clamp + NaN 挡板
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (0.0, 0.0),
        (0.5, 0.5),
        (1.0, 1.0),
        (2.0, 1.0),  # >1 夹到 1
        (-0.2, 0.0),  # <0 夹到 0
        (float("inf"), 1.0),
        (float("-inf"), 0.0),
        (float("nan"), 0.0),  # NaN 必须单独挡掉（min/max 对 NaN 不成立）
        (None, 0.0),  # 旧实现 Number(x ?? 0) 的 null 分支
        ("abc", 0.0),  # 非数字字符串 → NaN → 0.0
        ("", 0.0),
        ("0.5", 0.5),
    ],
)
def test_confidence_is_clamped(raw: object, expected: float) -> None:
    section = uuid4()
    question = _target("1", section_id=section)
    result = match_answers(questions=[question], extracted=[_extracted("1", confidence=raw)])
    assert result.matches[0].confidence == expected


def test_low_confidence_boundary_excludes_the_threshold_itself() -> None:
    """恰好等于阈值不算低置信；低置信编号回显目标原题号（而非抽取的 "01"）。"""
    assert LOW_CONFIDENCE_THRESHOLD == 0.82
    section = uuid4()
    questions = [_target("1", section_id=section), _target("2", section_id=section)]
    result = match_answers(
        questions=questions,
        extracted=[
            _extracted("01", confidence=LOW_CONFIDENCE_THRESHOLD),  # 等于阈值 → 不算低
            _extracted("2", confidence=0.8199),
        ],
    )
    assert result.low_confidence_numbers == ("2",)
    assert [match.number for match in result.matches] == ["1", "2"]


def test_answer_and_analysis_text_pass_through() -> None:
    """AnswerMatch 原样带出抽取到的答案/解析文本（供客户端展示，不在本层做清洗）。"""
    section = uuid4()
    question = _target("1", section_id=section)
    result = match_answers(
        questions=[question],
        extracted=[_extracted("1", answer="A=1", analysis="因为 1+1=2", confidence=0.9)],
    )
    assert result.matches[0].answer_text == "A=1"
    assert result.matches[0].analysis_text == "因为 1+1=2"
