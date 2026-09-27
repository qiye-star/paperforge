"""``crossvalidate.answer_letters``——选择题答案的字母集合（10d：只取作为选项字母出现的字母）。"""

from __future__ import annotations

import pytest

from jianti_domains.ingestion.crossvalidate import answer_letters


@pytest.mark.parametrize(
    ("answer", "letters"),
    [
        ("C", {"C"}),
        ("AC", {"A", "C"}),
        ("DE", {"D", "E"}),
        ("C. Beijing", {"C"}),
        ("B. 25 years", {"B"}),
        ("C.不太可能", {"C"}),
        ("A.(8x+4)/4t=(11x-2)/6t+3┋C.[4t(y+3)-4]/8=(6ty+2)/11", {"A", "C"}),
        ("A、C", {"A", "C"}),
        ("A. Spring", {"A"}),
        # 两种口径都取不到时退回全部 A-H 字母，不让格式奇怪的答案变成空集而"碰巧一致"。
        ("选BD", {"B", "D"}),
    ],
)
def test_answer_letters(answer: str, letters: set[str]) -> None:
    assert answer_letters(answer) == letters
