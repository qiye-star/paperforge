"""``jianti_domains.ingestion.answer_matching`` 的单元测试。

每条断言都指向 brief（``.superpowers/sdd/10-任务清单/task-5a-brief.md``）「规则」一节里的某一条
编号规则；没有构造不出来的用例，也没有只走过场的断言。规则 → 测试的映射：

- 规则 1（题号归一化）：``test_normalize_answer_number``
- 规则 2（按节匹配、不串号）：``test_*section*`` / ``test_cross_section_*`` / ``test_duplicate_*`` /
  ``test_section_label_*``（R19：节名经 ``section_keys`` 解析成 section id，解析不出退回全卷唯一候选）
- 规则 3（不分 status，去掉 approved 门槛）：``test_no_approved_gate_*``
- 规则 4（四类分区、稳定顺序）：``test_four_partitions_*`` / ``test_missing_numbers_*`` /
  ``test_output_order_*`` / ``test_empty_number_extraction_is_dropped`` /
  ``test_illegal_extracted_number_lands_in_unknown_numbers``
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
    normalize_section_key,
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
    """节名解析到唯一一节 → 只在该节内匹配，另一节的同号题不被串到。"""
    section_a, section_b = uuid4(), uuid4()
    question_a = _target("1", section_id=section_a)
    question_b = _target("1", section_id=section_b)
    result = match_answers(
        questions=[question_a, question_b],
        extracted=[_extracted("1", section="B 卷")],
        section_keys={section_a: ["A 卷"], section_b: ["B 卷"]},
    )
    assert [match.question_id for match in result.matches] == [question_b.question_id]
    assert result.matches[0].section_id == section_b
    assert result.unknown_numbers == ()  # A 节的 1 没有被误配


def test_resolved_section_without_the_number_does_not_spill_to_whole_paper() -> None:
    """节名解析到唯一一节后，**该节内没有这个题号也不外溢到全卷** → 进 unknown 交人工绑定。

    ``_resolve_target`` 解析成功时只用该节的候选：找不到就是找不到，绝不因为全卷别处恰好有唯一
    同号题就替教师去猜。这里抽取的 "5" 标了「英语」，但英语节只有 "7"，而数学节有唯一的 "5"——
    若有人给解析成功的分支加回全卷 fallback，这个 "5" 会被误配到数学节，两条断言即失败。
    """
    math, english = uuid4(), uuid4()
    math_five = _target("5", section_id=math, answer="")
    english_seven = _target("7", section_id=english)
    result = match_answers(
        questions=[math_five, english_seven],
        extracted=[_extracted("5", section="英语")],
        section_keys={math: ["数学"], english: ["英语"]},
    )
    assert result.matches == ()  # 英语节没有 5；数学节的唯一 5 绝不被外溢匹配
    assert result.unknown_numbers == ("5",)


def test_unresolved_section_label_falls_back_to_whole_paper_uniqueness() -> None:
    """节名解析不出唯一一节（对不上任何 key）→ 退回**全卷唯一候选**规则，而非直接进 unknown。

    这条取代了修复前「节名对不上任何节 → 直接 unknown」的旧断言：R19 明确裁定「未解析的节名
    与没有节名同义」，一律退到全卷唯一候选规则。
    """
    section = uuid4()
    question = _target("1", section_id=section)
    result = match_answers(
        questions=[question],
        extracted=[_extracted("1", section="第三节")],
        section_keys={section: ["数学"]},
    )
    assert [match.question_id for match in result.matches] == [question.question_id]
    assert result.unknown_numbers == ()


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
        extracted=[_extracted("4", section="数学")],
        section_keys={section: ["数学"]},
    )
    assert result.matches == ()
    assert result.unknown_numbers == ("4",)


# --------------------------------------------------------------------------------------
# 规则 2（R19 修复轮）— 用 section_keys 把模型的节名解析成 section id
# --------------------------------------------------------------------------------------


def test_section_label_resolves_to_named_section_so_number_is_not_crossed() -> None:
    """串号 case：两节各有一道 5 题，抽取标了「英语」→ 必须命中英语节的 5，不能串到数学节。

    修复前 ``section`` 只跟 ``str(section_id)`` 比，生产里永远比不中 → 退回全卷候选 → 两节同号
    只能进 unknown，本题的英语答案就丢了。
    """
    english, math = uuid4(), uuid4()
    english_five = _target("5", section_id=english)
    math_five = _target("5", section_id=math)
    result = match_answers(
        questions=[english_five, math_five],
        extracted=[_extracted("5", section="英语")],
        section_keys={english: ["英语"], math: ["数学"]},
    )
    assert [match.question_id for match in result.matches] == [english_five.question_id]
    assert result.matches[0].section_id == english
    assert result.unknown_numbers == ()


def test_section_label_resolves_through_longer_printed_key() -> None:
    """模型的「英语」要对得上库里**印得更长**的「英语部分」（互相包含）→ 仍能解析。

    库里只印 ``"英语部分"``（**不**提供等值的 ``"英语"`` key），所以这条只能靠包含路径解析；
    若把包含判定删掉退化成精确相等，解析失败 → 全卷两候选 → 哨兵 ``math_five`` 使 "5" 进
    ``unknown``，断言即失败。
    """
    english, math = uuid4(), uuid4()
    english_five = _target("5", section_id=english)
    math_five = _target("5", section_id=math)  # 哨兵：解析失败时全卷两候选 → unknown
    result = match_answers(
        questions=[english_five, math_five],
        extracted=[_extracted("5", section="英语")],
        section_keys={english: ["英语部分"], math: ["数学"]},
    )
    assert [match.question_id for match in result.matches] == [english_five.question_id]
    assert result.unknown_numbers == ()


def test_section_label_without_keys_cannot_resolve_so_number_is_ambiguous() -> None:
    """同样的「英语」标签，不给 section_keys → 解析不出节 → 退回全卷唯一候选 → 两节同号 unknown。"""
    english, math = uuid4(), uuid4()
    result = match_answers(
        questions=[_target("5", section_id=english), _target("5", section_id=math)],
        extracted=[_extracted("5", section="英语")],
    )
    assert result.matches == ()
    assert result.unknown_numbers == ("5",)


def test_section_label_matching_two_sections_is_unresolved() -> None:
    """同一个 key 挂到两节 → 解析不出唯一一节 → 退回全卷唯一候选（唯一命中、多候选不猜）。"""
    first, second = uuid4(), uuid4()
    only_first = _target("7", section_id=first)
    result = match_answers(
        questions=[
            _target("5", section_id=first),
            _target("5", section_id=second),
            only_first,
        ],
        extracted=[_extracted("5", section="英语"), _extracted("7", section="英语")],
        section_keys={first: ["英语"], second: ["英语"]},
    )
    assert [match.question_id for match in result.matches] == [only_first.question_id]
    assert result.unknown_numbers == ("5",)


def test_section_label_matching_no_key_falls_back_to_uniqueness_rule() -> None:
    """节名对不上任何 key → 同样退回全卷唯一候选：唯一题号命中，同号两节仍进 unknown。"""
    section_a, section_b = uuid4(), uuid4()
    unique = _target("1", section_id=section_a)
    result = match_answers(
        questions=[unique, _target("5", section_id=section_a), _target("5", section_id=section_b)],
        extracted=[_extracted("1", section="第三节"), _extracted("5", section="第三节")],
        section_keys={section_a: ["数学"], section_b: ["物理"]},
    )
    assert [match.question_id for match in result.matches] == [unique.question_id]
    assert result.unknown_numbers == ("5",)


@pytest.mark.parametrize(
    ("label", "key"),
    [
        ("英语", "英语听力部分"),  # key 包含 label（库里印得更长）
        ("英语听力", "英语"),  # label 包含 key
        ("【英语】", "英语"),  # 剥掉包裹的方括号
        ("（英语）", "英语"),  # 全角括号 → 半角 → 剥掉
        (" 英语 ", "英语"),  # 首尾空白
        ("ABC", "abc"),  # casefold
    ],
)
def test_section_label_comparison_is_normalized(label: str, key: str) -> None:
    """两侧都过 normalize_section_key：空白 / 全角 / 大小写 / 包裹括号 / 互相包含都算同一节。"""
    target_section, other_section = uuid4(), uuid4()
    wanted = _target("1", section_id=target_section)
    decoy = _target("1", section_id=other_section)  # 解析失败时全卷两候选 → unknown（能失败的哨兵）
    result = match_answers(
        questions=[wanted, decoy],
        extracted=[_extracted("1", section=label)],
        section_keys={target_section: [key], other_section: ["数学"]},
    )
    assert [match.question_id for match in result.matches] == [wanted.question_id]
    assert result.unknown_numbers == ()


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("英语", "英语"),
        ("  英语  ", "英语"),
        ("【英语】", "英语"),
        ("[英语]", "英语"),
        ("（英语）", "英语"),
        ("(英语)", "英语"),
        ("ＡＢＣ", "abc"),  # 全角拉丁字母 → 半角 → casefold
        ("英语 １", "英语 1"),  # 全角数字 → 半角
        ("", ""),
        ("【】", ""),  # 只有括号 → 空
    ],
)
def test_normalize_section_key(raw: str, expected: str) -> None:
    assert normalize_section_key(raw) == expected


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


def test_missing_numbers_not_suppressed_by_analysis_only_match() -> None:
    """只带回解析、``answer`` 为空的命中**不算**「拿到答案」：该题仍在 missing_numbers。

    规格 §2.6 的「仍缺答案」读作「现有答案为空 **且** 没有任何命中提供非空 answer 文本」；
    前端的四类统计依赖这条——一条 analysis-only 命中不是一条可写入的答案（它仍会进 ``matches``
    供界面展示解析，但不能把该题从缺答案名单里划掉）。
    """
    section = uuid4()
    blank = _target("1", section_id=section, answer="")
    result = match_answers(
        questions=[blank],
        extracted=[_extracted("1", answer="", analysis="解析：由勾股定理得", confidence=0.9)],
    )
    assert [match.number for match in result.matches] == ["1"]  # 命中仍记录（供展示解析）
    assert result.missing_numbers == ("1",)  # 但没拿到答案文本 → 仍缺答案


def test_missing_numbers_cleared_by_a_match_that_carries_an_answer() -> None:
    """带非空 ``answer`` 的命中才算补上：该题不进 missing_numbers（与上一条互为反面）。"""
    section = uuid4()
    blank = _target("1", section_id=section, answer="")
    result = match_answers(
        questions=[blank],
        extracted=[_extracted("1", answer="A", analysis="", confidence=0.9)],
    )
    assert [match.number for match in result.matches] == ["1"]
    assert result.missing_numbers == ()


def test_missing_numbers_preserve_question_input_order() -> None:
    """missing_numbers 多元素时按 questions 输入顺序稳定输出（不排序、不洗牌）。"""
    section = uuid4()
    questions = [
        _target("3", section_id=section, answer=""),
        _target("1", section_id=section, answer=""),  # 题号无序：输出照输入顺序，不按数字排
        _target("2", section_id=section, answer="已有答案"),  # 有答案 → 不进 missing
    ]
    result = match_answers(questions=questions, extracted=[])
    assert result.missing_numbers == ("3", "1")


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


def test_illegal_extracted_number_lands_in_unknown_numbers() -> None:
    """非法题号 ``"5-1"`` 匹配不上任何合法题号 → 连同原样写法进 unknown（不止归一化原样返回）。

    归一化测试只证明 ``normalize_answer_number("5-1") == "5-1"``；这条证明它在**匹配层**的落点：
    不猜成 "5"、不静默丢弃，原样交给教师人工绑定（硬伤 #5 的场景）。
    """
    section = uuid4()
    question = _target("5", section_id=section)
    result = match_answers(
        questions=[question],
        extracted=[_extracted("5-1")],
    )
    assert result.matches == ()
    assert result.unknown_numbers == ("5-1",)


def test_blank_answer_and_analysis_record_is_dropped_from_every_partition() -> None:
    """答案与解析都为空的抽取项**不算一条答案**：四个分区里都不出现。

    旧实现 ``answer || analysis ? [...] : []`` 就是丢弃。没有这道过滤时空白记录会「命中」题目：
    未答题被误判为已答（不进 ``missing_numbers``），已答题被一条空记录覆盖。
    """
    section = uuid4()
    unanswered = _target("1", section_id=section, answer="")
    answered = _target("2", section_id=section, answer="已有答案")
    result = match_answers(
        questions=[unanswered, answered],
        extracted=[
            _extracted("1", answer="", analysis=""),  # 空答案 + 空解析
            _extracted("2", answer="", analysis="   "),  # 纯空白解析也算空
        ],
    )
    assert result.matches == ()
    assert result.low_confidence_numbers == ()
    assert result.unknown_numbers == ()
    # 未答题仍缺答案 → 进 missing；已答题保持原样（既不在 missing 也不在别处）。
    assert result.missing_numbers == ("1",)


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
    """恰好等于阈值不算低置信；低置信编号回显**目标原题号**（不是抽取的 ``"01"``）。

    低置信项特意用抽取 ``"01"`` / 目标 ``"1"``：这样「回显目标题号」与「回显抽取题号」会产出不同
    的字符串，翻转实现即失败（若两者同号，两种实现都得到同一结果，钉不住这条不对称）。
    """
    assert LOW_CONFIDENCE_THRESHOLD == 0.82
    section = uuid4()
    questions = [_target("1", section_id=section), _target("2", section_id=section)]
    result = match_answers(
        questions=questions,
        extracted=[
            _extracted("01", confidence=0.8199),  # 低于阈值 → 低置信；目标原题号是 "1"
            _extracted("2", confidence=LOW_CONFIDENCE_THRESHOLD),  # 恰好等于阈值 → 不算低
        ],
    )
    assert result.low_confidence_numbers == ("1",)  # 目标原题号，不是抽取的 "01"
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
