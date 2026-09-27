"""``jianti_domains.bank.question_groups``：同一道题合并显示的规则（docs/rebuild/10f §四，决策 42）。

题干取自本地库里真实的题（2021 / 2022 答案卷），不自己编。
"""

from __future__ import annotations

import inspect
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest

from jianti_domains.bank.question_groups import (
    MemberFacts,
    ambiguous_fingerprints,
    answers_disagree,
    choose_main,
    comparable_stem,
    has_answer,
    plan_leave,
    question_fingerprint,
    should_switch_main_on_join,
)

_STEM = "下列说法与漫画《过沟》的寓意最接近的一项是（    ）"
_OPTIONS = [
    {"key": "A", "content": "团结就是力量"},
    {"key": "B", "content": "失败是成功之母"},
    {"key": "C", "content": "三思而后行"},
    {"key": "D", "content": "条条大路通罗马"},
]


def _fp(**overrides: object) -> str | None:
    fields: dict[str, object] = {
        "type": "single",
        "stem": _STEM,
        "options": _OPTIONS,
        "material_content": None,
        "image_count": 1,
    }
    fields.update(overrides)
    return question_fingerprint(**fields)  # type: ignore[arg-type]


def test_same_question_from_two_copies_has_the_same_fingerprint() -> None:
    reformatted = [{"key": o["key"], "content": f" {o['content']}。"} for o in _OPTIONS]
    assert _fp() is not None
    assert _fp() == _fp(stem=_STEM.replace("（    ）", "( )"), options=reformatted)


def test_answer_and_analysis_are_not_part_of_the_fingerprint() -> None:
    """纯试卷的题（没有答案）要能与答案卷的同一题合并——指纹的入参里根本没有答案与解析。"""
    parameters = inspect.signature(question_fingerprint).parameters
    assert "answer" not in parameters
    assert "analysis" not in parameters


@pytest.mark.parametrize(
    "change",
    [
        {"type": "fill"},
        {"type": "answer"},
        {"stem": _STEM.replace("过沟", "过河")},
        {"options": [*_OPTIONS[:3], {"key": "D", "content": "行百里者半九十"}]},
        {"options": list(reversed(_OPTIONS))},
        {"material_content": "阅读下面的短文，回答问题。"},
        {"image_count": 2},
    ],
)
def test_any_structural_difference_changes_the_fingerprint(change: dict[str, object]) -> None:
    assert _fp(**change) != _fp()


def test_single_and_multiple_count_as_the_same_type() -> None:
    """v2：纯试卷没有答案，模型判单选；答案卷的答案有几个字母，模型判多选——同一道题。

    2021 试卷 × 答案卷实测：没对上的 32 道里有 26 道是这个原因。
    """
    assert _fp(type="single") == _fp(type="multiple")
    assert _fp(type="single") != _fp(type="fill")


def test_formula_delimiters_are_ignored() -> None:
    """v2：同一个公式，识别时一份带 ``$`` 一份不带（2021 数学第 20 题）。"""
    options = [{"key": "A", "content": "$8x+4/4t=11x-2/6t+3$"}, {"key": "B", "content": "$8x+4/4t=11x-2/6t$"}]
    plain = [{"key": "A", "content": "8x+4/4t=11x-2/6t+3"}, {"key": "B", "content": "8x+4/4t=11x-2/6t"}]
    stem = "设每箱橙子 $x$ 斤，列出方程"
    assert _fp(stem=stem, options=options) == _fp(stem=stem.replace("$", ""), options=plain)


@pytest.mark.parametrize("stem", ["___________", "＿＿＿＿＿＿", "如图", "(  )", "计算：____", ""])
def test_short_or_blank_stems_do_not_take_part(stem: str) -> None:
    """2022 英语第 26~28 题的题干只是一串下划线（完形的空）——按文字会把三道不同的题认成一道。"""
    assert _fp(stem=stem) is None


def test_comparable_stem_drops_blank_lines() -> None:
    assert comparable_stem("I ____ to school by bus.") == "itoschoolbybus"


def test_fingerprints_repeated_inside_one_document_are_ambiguous() -> None:
    a, b = _fp(), _fp(stem=_STEM + "？")
    assert ambiguous_fingerprints([a, b, a, None, None]) == {a}


def test_has_answer_needs_present_status_and_nonblank_text() -> None:
    assert has_answer(answer_status="present", answer="D")
    assert not has_answer(answer_status="present", answer="  ")
    assert not has_answer(answer_status="missing", answer="D")


def _member(
    *, answer: bool, analysis: bool = False, minutes: int = 0, qid: UUID | None = None
) -> MemberFacts:
    return MemberFacts(
        question_id=qid or uuid4(),
        document_id=uuid4(),
        has_answer=answer,
        has_analysis=analysis,
        created_at=datetime(2026, 9, 27, tzinfo=UTC) + timedelta(minutes=minutes),
    )


def test_main_prefers_answer_then_analysis_then_earlier() -> None:
    paper = _member(answer=False, minutes=0)
    answer_only = _member(answer=True, minutes=5)
    with_analysis = _member(answer=True, analysis=True, minutes=9)
    assert choose_main([paper, answer_only]) == answer_only
    assert choose_main([paper, answer_only, with_analysis]) == with_analysis
    earlier = _member(answer=True, analysis=True, minutes=1)
    assert choose_main([with_analysis, earlier]) == earlier
    with pytest.raises(ValueError, match="至少一道"):
        choose_main([])


def test_join_switches_main_only_from_answerless_to_answered_and_not_when_pinned() -> None:
    paper, answered = _member(answer=False), _member(answer=True)
    assert should_switch_main_on_join(main=paper, newcomer=answered, pinned=False)
    assert not should_switch_main_on_join(main=paper, newcomer=answered, pinned=True)
    richer = _member(answer=True, analysis=True)
    assert not should_switch_main_on_join(main=answered, newcomer=richer, pinned=False)
    assert not should_switch_main_on_join(main=paper, newcomer=_member(answer=False), pinned=False)


def test_leave_plan() -> None:
    a, b = _member(answer=True), _member(answer=False)
    # 主版本离开，剩两道：选出新主版本，不解散。
    assert plan_leave(remaining=[a, b], leaving_is_main=True).new_main == a
    assert not plan_leave(remaining=[a, b], leaving_is_main=True).dissolve
    # 非主版本离开：主版本不变。
    assert plan_leave(remaining=[a, b], leaving_is_main=False).new_main is None
    # 只剩一道：解散（离开的是主版本时仍给出接任者——它要拿到抄过来的内容）。
    solo = plan_leave(remaining=[b], leaving_is_main=True)
    assert solo.dissolve
    assert solo.new_main == b
    assert plan_leave(remaining=[], leaving_is_main=True) == plan_leave(remaining=[], leaving_is_main=False)


def test_answers_disagree_ignores_blanks_and_formatting() -> None:
    assert not answers_disagree(["D", " d。", ""])
    assert answers_disagree(["AD", "A"])
    assert not answers_disagree([])
