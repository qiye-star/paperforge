"""按节校验取代旧实现的整卷连续性 throw——用 2020 答案的实测序列做基准。

``lib/document-extraction.ts:186`` 在全卷题号不连续时直接
``throw new Error("整卷题号不连续，缺少第 X 题")``，这批真实数据一条也落不了库。
序列出处：``docs/rebuild/16`` §1.2。

## 关于 ``_real_2020()`` 题目总数的一处订正

task-6-brief.md 原文这条用例写的是 ``assert report.accepted_total == len(qs) == 60``，但
``_real_2020()`` 生成的题目数逐段实算是 25（英语 1..24,26）+ 23（语文 1..18,20..24）+
11（数学 1..11）= **59**，不是 60——brief 原文这个字面量本身是笔误（与它自己给出的构造代码
不自洽），不是这里的算法或测试设计有问题。以下断言把字面量订正为 59，其余逻辑（尤其是
``gaps == [(25,), (19,), ()]`` 这条三段式核心断言）与 brief 原文完全一致，见 task-6-report.md。
"""

import pytest

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.ingestion.numbering import build_numbering_report
from jianti_domains.ingestion.schema import ParsedQuestion
from tests.unit._extraction_factories import parsed_question, parsed_section

_S = (parsed_section(0, "英语部分"), parsed_section(1, "语文部分"), parsed_section(2, "数学部分"))


def _real_2020() -> list[ParsedQuestion]:
    nums = (
        [("英语部分", str(n)) for n in [*range(1, 25), 26]]
        + [("语文部分", str(n)) for n in [*range(1, 19), *range(20, 25)]]
        + [("数学部分", str(n)) for n in range(1, 12)]
    )
    return [parsed_question(section_label=s, number=n) for s, n in nums]


def test_real_2020_sequence_is_accepted_whole() -> None:
    qs = _real_2020()
    report = build_numbering_report(qs, _S, declared_total=len(qs))
    assert report.accepted_total == len(qs) == 59
    assert [s.gaps for s in report.sections] == [(25,), (19,), ()]  # 缺号只是诊断


def test_cross_section_duplicate_numbers_are_legal() -> None:
    qs = [
        parsed_question(section_label="英语部分", number="1"),
        parsed_question(section_label="数学部分", number="1"),
    ]
    report = build_numbering_report(qs, _S, declared_total=2)
    assert report.accepted_total == 2 and all(not s.duplicates for s in report.sections)


def test_in_section_duplicates_and_invalid_numbers_are_diagnostics() -> None:
    qs = [
        parsed_question(section_label="英语部分", number="1"),
        parsed_question(section_label="英语部分", number="1"),
        parsed_question(section_label="英语部分", number="01"),
    ]
    report = build_numbering_report(qs, _S, declared_total=1)
    section = report.sections[0]
    assert section.accepted == ("1",) and section.duplicates == ("1",) and section.invalid == ("01",)


def test_non_question_sections_are_skipped() -> None:
    sections = (parsed_section(0, "考情汇总", is_question_section=False), parsed_section(1, "英语部分"))
    qs = [parsed_question(section_label="英语部分", number="1")]
    report = build_numbering_report(qs, sections, declared_total=1)
    assert report.sections[0].accepted == () and report.accepted_total == 1


def test_zero_questions_and_count_mismatch_are_protocol_violations() -> None:
    with pytest.raises(ExtractionProtocolError):
        build_numbering_report([], _S, declared_total=3)
    with pytest.raises(ExtractionProtocolError):
        build_numbering_report([parsed_question(section_label="英语部分", number="1")], _S, declared_total=9)


def test_diagnostics_shape_is_stable() -> None:
    d = build_numbering_report(_real_2020(), _S, declared_total=59).as_diagnostics()
    assert d["declaredTotal"] == 59 and d["acceptedTotal"] == 59
    assert d["sections"][0]["gaps"] == [25] and d["sections"][0]["label"] == "英语部分"
