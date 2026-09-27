"""``jianti_domains.bank.text_rules``：``js_length``/``balanced_math``/``FIGURE_REFERENCE`` 的直接断言。

Task 4 遗留自 Task 2 review 的两处收尾之一：``js_length`` 对孤立代理项（模型输出经
``json.loads`` 解码后可能出现，例如 ``json.loads('"\\ud800"')``）原实现会抛
``UnicodeEncodeError``，这里补上直接断言；其余断言覆盖 emoji 计数、LaTeX 配平、图形引用正则
的边界，供 ``variation_rules.py`` 复用时有独立的最小回归。
"""

from __future__ import annotations

import json

from jianti_domains.bank.text_rules import FIGURE_REFERENCE, balanced_math, js_length


def test_js_length_of_astral_char_is_two() -> None:  # emoji 是代理对，JS 里按 2 个码元算
    assert js_length("\U0001f600") == 2


def test_js_length_of_ascii_is_code_unit_count() -> None:
    assert js_length("abc") == 3


def test_js_length_tolerates_lone_surrogate_from_json_decode() -> None:
    # 模型输出经 json.loads 解码后可能带孤立代理项；裸 `.encode("utf-16-le")` 会在这类输入上
    # 抛 UnicodeEncodeError，但 JS String.length 对孤立代理项照样能数——js_length 必须一样宽容。
    lone_surrogate = json.loads('"\\ud800"')
    assert js_length(lone_surrogate) == 1


def test_balanced_math_true_with_escaped_dollar_and_paired_dollars() -> None:
    assert balanced_math("\\$ 与 $x$") is True


def test_balanced_math_false_with_single_unescaped_dollar() -> None:
    assert balanced_math("$x") is False


def test_figure_reference_matches_ru_tu() -> None:
    assert FIGURE_REFERENCE.search("如图，三角形 ABC") is not None


def test_figure_reference_matches_gen_ju_xia_tu() -> None:
    assert FIGURE_REFERENCE.search("根据下图，求面积") is not None


def test_figure_reference_matches_tu_zhong() -> None:
    assert FIGURE_REFERENCE.search("图中阴影部分") is not None


def test_figure_reference_matches_tu_shi() -> None:  # 「图示」单独出现，不借助「如图」子串
    assert FIGURE_REFERENCE.search("图示如下所述") is not None


def test_figure_reference_does_not_match_tu_shu() -> None:
    assert FIGURE_REFERENCE.search("图书馆有很多书") is None
