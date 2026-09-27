"""``jianti_domains.taxonomy`` 与前端 ``education-taxonomy.ts`` 逐项一致（docs/rebuild/10d §四）。

前后端各持一份预置标签：前端给标签输入框出候选，后端给识题后的标签分类调用出词表。任何一边改了
另一边没改，教师在审核台看到的候选与模型能选的词表就会分叉——这里直接解析那份 TS 源码比对。
TS 文件里只有字面量数组/对象（逐字移植自旧系统），用正则取字面量足够，不需要起 node。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from jianti_domains.taxonomy import (
    ALL_GRADES,
    CHINA_REGIONS,
    EDUCATION_STAGES,
    GRADES_BY_STAGE,
    SUBJECTS,
    contextual_preset_tags,
    preset_tags,
    stage_from_grade,
    textbook_editions,
)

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


def _ts_textbook_editions(source: str, subject: str, stage: str) -> tuple[str, ...]:
    safe_subject = subject if subject in SUBJECTS else "数学"
    by_subject = _keyed_arrays(_block(source, "const textbookBySubject"))
    common = _STRING.findall(_block(source, "const commonTextbookEditions"))
    editions = by_subject.get(safe_subject, common)
    if safe_subject == "数学" and stage != "high":
        stage_editions = ["人教版", *(e for e in editions if not re.match(r"^人教[AB]版$", e))]
    else:
        stage_editions = editions
    return tuple(dict.fromkeys([*stage_editions, "其他版本"]))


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


def test_china_regions_match_the_frontend_list_in_order() -> None:
    regions_block = _block(_source(), "export const chinaRegions")
    assert tuple(_STRING.findall(regions_block)) == CHINA_REGIONS
    assert len(CHINA_REGIONS) == 35


def test_grades_by_stage_match_the_frontend() -> None:
    ts_grades = _keyed_arrays(_block(_source(), "export const gradesByStage"))
    for stage in EDUCATION_STAGES:
        assert GRADES_BY_STAGE[stage] == tuple(ts_grades[stage])


def test_all_grades_is_the_flattened_grades_by_stage_in_stage_order() -> None:
    assert ALL_GRADES == tuple(
        grade for stage in EDUCATION_STAGES for grade in GRADES_BY_STAGE[stage]
    )
    assert len(ALL_GRADES) == 12


@pytest.mark.parametrize("subject", SUBJECTS)
@pytest.mark.parametrize("stage", EDUCATION_STAGES)
def test_textbook_editions_match_the_frontend_for_every_subject_and_stage(subject: str, stage: str) -> None:
    assert textbook_editions(subject, stage) == _ts_textbook_editions(_source(), subject, stage)  # type: ignore[arg-type]


def test_textbook_editions_unknown_subject_falls_back_to_math_like_the_frontend() -> None:
    assert textbook_editions("天文", "primary") == textbook_editions("数学", "primary")


@pytest.mark.parametrize(
    ("region", "textbook"),
    [
        (None, None),
        ("全国", "其他版本"),
        ("广东", "人教版"),
        ("上海", None),
        (None, "沪教版"),
    ],
)
def test_contextual_preset_tags_match_the_frontend(region: str | None, textbook: str | None) -> None:
    subject, stage = "数学", "high"
    expected = [
        *preset_tags(subject, stage),  # type: ignore[arg-type]
        "课程标准·高中",
    ]
    if region and region != "全国":
        expected.append(f"地区·{region}")
    if textbook and textbook != "其他版本":
        expected.append(f"教材·{textbook}")
    assert contextual_preset_tags(subject, stage, region, textbook) == tuple(  # type: ignore[arg-type]
        dict.fromkeys(expected)
    )


def test_contextual_preset_tags_uses_compulsory_education_label_below_high_school() -> None:
    tags = contextual_preset_tags("语文", "middle")
    assert "课程标准·义务教育" in tags
    assert "课程标准·高中" not in tags
