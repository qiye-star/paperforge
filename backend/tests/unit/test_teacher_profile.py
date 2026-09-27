"""``jianti_domains.bank.profile``：教师档案的校验与变式可用标签（docs/rebuild/11 Task 7，R2）。

校验照旧 ``app/api/teacher-profile/route.ts`` 的三条（文案逐字）：地区必须在 ``CHINA_REGIONS``；
教材 trim 后非空、≤ 32 个 UTF-16 码元、不含 ``\\x00-\\x1f``；年级全部合法且不重复、保留输入顺序。
可用标签照旧 ``lib/tag-catalog.ts::getTagCatalog``：情境预置标签在前，本租户目录里的自定义标签
去重后接在后面。
"""

from __future__ import annotations

import pytest

from jianti_core.errors import ValidationError
from jianti_domains.bank.profile import (
    DEFAULT_PROFILE,
    TeacherProfile,
    allowed_variation_tags,
    validate_teacher_profile,
)
from jianti_domains.taxonomy import contextual_preset_tags


def test_default_profile_is_the_legacy_fallback() -> None:
    assert DEFAULT_PROFILE == TeacherProfile(region="全国", textbook="人教版", grades=())


def test_valid_profile_trims_the_textbook_and_keeps_grade_order() -> None:
    profile = validate_teacher_profile("浙江", "  浙教版 ", ["高二", "七年级", "三年级"])
    assert profile == TeacherProfile(region="浙江", textbook="浙教版", grades=("高二", "七年级", "三年级"))


def test_empty_grade_list_is_valid() -> None:
    assert validate_teacher_profile("全国", "人教版", []).grades == ()


def _message(excinfo: pytest.ExceptionInfo[ValidationError]) -> str:
    assert excinfo.value.code == "validation_failed"
    return excinfo.value.message


@pytest.mark.parametrize("region", ["", "浙江省", "火星", "全 国"])
def test_region_must_be_one_of_the_35_regions(region: str) -> None:
    with pytest.raises(ValidationError) as excinfo:
        validate_teacher_profile(region, "人教版", [])
    assert _message(excinfo) == "地区选项无效"


@pytest.mark.parametrize("textbook", ["", "   ", "字" * 33, "人教\x07版", "人教\n版", "\U00020000" * 17])
def test_invalid_textbooks(textbook: str) -> None:
    with pytest.raises(ValidationError) as excinfo:
        validate_teacher_profile("全国", textbook, [])
    assert _message(excinfo) == "教材版本无效"


@pytest.mark.parametrize("textbook", ["字" * 32, "\U00020000" * 16, "人教版\x7f"])
def test_textbook_limits_are_the_legacy_ones(textbook: str) -> None:
    """32 按 JS ``.length`` 数（astral 字符算 2）；控制字符只拦 ``\\x00-\\x1f``（``\\x7f`` 旧实现放行）。"""
    assert validate_teacher_profile("全国", textbook, []).textbook == textbook


@pytest.mark.parametrize("grades", [["高四"], ["高一", "高一"], ["七年级", ""], ["初一"]])
def test_grades_must_be_known_and_distinct(grades: list[str]) -> None:
    with pytest.raises(ValidationError) as excinfo:
        validate_teacher_profile("全国", "人教版", grades)
    assert _message(excinfo) == "任教年级包含无效选项"


def test_allowed_tags_put_contextual_presets_first_then_custom_deduplicated() -> None:
    profile = TeacherProfile(region="浙江", textbook="浙教版", grades=())
    presets = contextual_preset_tags("数学", "middle", "浙江", "浙教版")
    tags = allowed_variation_tags(
        "数学", "middle", profile, ["几何", "自编·压轴", "几何证明", "自编·压轴", "错题"]
    )
    assert tags[: len(presets)] == presets
    assert tags[len(presets) :] == ("自编·压轴", "错题")  # 与预置重复的「几何」「几何证明」只出现一次
    assert "地区·浙江" in presets
    assert "教材·浙教版" in presets


def test_national_region_adds_no_region_tag() -> None:
    tags = allowed_variation_tags("语文", "high", DEFAULT_PROFILE, [])
    assert tags == contextual_preset_tags("语文", "high", "全国", "人教版")
    assert not any(tag.startswith("地区·") for tag in tags)
    assert "教材·人教版" in tags
