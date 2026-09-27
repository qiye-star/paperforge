"""``jianti_domains.taxonomy`` 与前端 ``education-taxonomy.ts`` 逐项一致（docs/rebuild/10d §四）。

前后端各持一份预置标签：前端给标签输入框出候选，后端给识题后的标签分类调用出词表。任何一边改了
另一边没改，教师在审核台看到的候选与模型能选的词表就会分叉——这里直接解析那份 TS 源码比对。
TS 文件里只有字面量数组/对象（逐字移植自旧系统），用正则取字面量足够，不需要起 node。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from jianti_domains.taxonomy import EDUCATION_STAGES, SUBJECTS, preset_tags, stage_from_grade

_REPO = Path(__file__).resolve().parents[3]
_TS = _REPO / "frontend" / "packages" / "domain" / "src" / "education-taxonomy.ts"
_STRING = re.compile(r'"([^"]*)"')


def _source() -> str:
    return _TS.read_text(encoding="utf-8")


def _block(source: str, start_marker: str) -> str:
    """从 ``start_marker`` 之后的 ``=``（跳过 ``Record<…, string[]>`` 这类类型注解里的括号）起，
    取到与第一个 ``{``/``[`` 配对的闭括号为止；marker 本身以 ``{`` 结尾时直接从它开始。"""
    start = source.index(start_marker)
    if not start_marker.endswith("{"):
        start = source.index("=", start)
    opening = min(i for i in (source.find("{", start), source.find("[", start)) if i != -1)
    pairs = {"{": "}", "[": "]"}
    stack = [pairs[source[opening]]]
    for index in range(opening + 1, len(source)):
        char = source[index]
        if char in pairs:
            stack.append(pairs[char])
        elif stack and char == stack[-1]:
            stack.pop()
            if not stack:
                return source[opening : index + 1]
    raise AssertionError(f"没找到 {start_marker} 的闭括号")


def _keyed_arrays(block: str) -> dict[str, list[str]]:
    pairs = re.findall(r"(\w+|[一-鿿]+):\s*\[(.*?)\]", block, re.S)
    return {key: _STRING.findall(body) for key, body in pairs}


def _ts_preset_tags(source: str, subject: str, stage: str) -> tuple[str, ...]:
    common = _keyed_arrays(_block(source, "const commonBySubject"))[subject]
    stage_specific_block = _block(source, "const stageSpecific")
    if subject == "数学":
        specific = _keyed_arrays(_block(source, "const mathTags")).get(stage, [])
    else:
        match = re.search(re.escape(subject) + r":\s*\{", stage_specific_block)
        specific = _keyed_arrays(_block(stage_specific_block, match.group(0))).get(stage, []) if match else []
    return tuple(dict.fromkeys([*common, *specific]))


def test_subjects_match_the_frontend_list_in_order() -> None:
    subjects_block = _block(_source(), "export const subjects")
    assert tuple(_STRING.findall(subjects_block)) == SUBJECTS


def test_stages_match() -> None:
    stages_block = _block(_source(), "export const educationStages")
    assert tuple(re.findall(r'value:\s*"(\w+)"', stages_block)) == EDUCATION_STAGES


@pytest.mark.parametrize("subject", SUBJECTS)
@pytest.mark.parametrize("stage", EDUCATION_STAGES)
def test_preset_tags_match_the_frontend_for_every_subject_and_stage(subject: str, stage: str) -> None:
    assert preset_tags(subject, stage) == _ts_preset_tags(_source(), subject, stage)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("grade", "stage"),
    [
        (None, "middle"),
        ("", "middle"),
        ("六年级", "primary"),
        ("小学", "primary"),
        ("初一", "middle"),
        ("七年级", "middle"),
        ("九年级", "middle"),
        ("高三", "high"),
        ("高中", "high"),
    ],
)
def test_stage_from_grade_follows_the_frontend_rules(grade: str | None, stage: str) -> None:
    assert stage_from_grade(grade) == stage


def test_unknown_subject_falls_back_to_math_like_the_frontend() -> None:
    assert preset_tags("天文", "primary") == preset_tags("数学", "primary")
