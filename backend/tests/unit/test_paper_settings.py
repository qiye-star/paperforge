"""``jianti_domains.papers.settings``：``PaperSettings`` 的存储态往返与宽容读取（docs/plan/12 R2）。"""

from __future__ import annotations

import copy
from decimal import Decimal
from typing import Any

import pytest

from jianti_api.paper_schemas import settings_to_io
from jianti_domains.enums import QuestionType
from jianti_domains.papers.presets import FALLBACK_PRESET, PaperPreset
from jianti_domains.papers.settings import (
    FALLBACK_SECTIONS,
    PaperSettings,
    SectionSettings,
    resolve_section,
    settings_from_stored,
    settings_to_stored,
)


def _settings(**overrides: Any) -> PaperSettings:
    defaults: dict[str, Any] = {
        "preset_key": PaperPreset.CLASSROOM_QUIZ,
        "subject": "数学",
        "stage": "middle",
        "columns": 1,
        "show_candidate_info": True,
        "notice": "",
        "sections": FALLBACK_SECTIONS,
    }
    defaults.update(overrides)
    return PaperSettings(**defaults)


# ── 往返 ──────────────────────────────────────────────────────────────


def test_round_trip_preserves_every_field() -> None:
    settings = _settings(
        preset_key=PaperPreset.ZHONGKAO_MATH,
        subject="数学",
        stage="middle",
        columns=2,
        show_candidate_info=False,
        notice="请仔细审题",
        sections=(
            SectionSettings(
                "s1",
                "选择题",
                (QuestionType.SINGLE,),
                Decimal("5"),
                (Decimal("5"), Decimal("5"), Decimal("7.5")),
            ),
            SectionSettings("s2", "解答题", (QuestionType.ANSWER,), Decimal("12")),
        ),
    )
    stored = settings_to_stored(settings)
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored == settings


def test_stored_shape_is_camel_case_with_version_1() -> None:
    stored = settings_to_stored(_settings())
    assert stored["version"] == 1
    assert stored["presetKey"] == "classroom_quiz"
    assert stored["showCandidateInfo"] is True
    section = stored["sections"][0]  # type: ignore[index]
    assert set(section) == {"id", "title", "acceptedTypes", "defaultScore", "scoreSequence"}
    assert isinstance(section["defaultScore"], float)


# ── 宽容读取：回落场景 ────────────────────────────────────────────────


def test_empty_dict_falls_back_to_classroom_quiz_defaults() -> None:
    restored = settings_from_stored({}, fallback_subject="英语", fallback_stage="high")
    assert restored.preset_key == FALLBACK_PRESET
    assert restored.subject == "英语"
    assert restored.stage == "high"
    assert restored.columns == 1
    assert restored.show_candidate_info is True
    assert restored.notice == ""
    assert restored.sections == FALLBACK_SECTIONS


def test_unknown_preset_key_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["presetKey"] = "not_a_real_preset"
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.preset_key == FALLBACK_PRESET
    assert restored.sections == FALLBACK_SECTIONS


def test_duplicate_section_id_falls_back() -> None:
    stored = settings_to_stored(
        _settings(
            sections=(
                SectionSettings("dup", "A", (QuestionType.SINGLE,), Decimal("5")),
                SectionSettings("dup", "B", (QuestionType.ANSWER,), Decimal("10")),
            )
        )
    )
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.preset_key == FALLBACK_PRESET
    assert restored.sections == FALLBACK_SECTIONS


def test_wrong_version_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["version"] = 2
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


def test_missing_key_falls_back() -> None:
    stored = settings_to_stored(_settings())
    del stored["columns"]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


def test_non_dict_falls_back() -> None:
    assert settings_from_stored(None, fallback_subject="数学", fallback_stage="middle").sections == (
        FALLBACK_SECTIONS
    )
    assert settings_from_stored(
        "garbage", fallback_subject="数学", fallback_stage="middle"
    ).sections == (FALLBACK_SECTIONS)
    assert settings_from_stored([], fallback_subject="数学", fallback_stage="middle").sections == (
        FALLBACK_SECTIONS
    )


def test_out_of_range_section_score_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["sections"][0]["defaultScore"] = 100.3  # type: ignore[index]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


# ── 宽容读取的边界须与 PaperSettingsIO 一致（控制方 review，R2） ────────────────


def _non_fallback_settings() -> PaperSettings:
    """一份**处处**都不等于回落默认值的合法设置——``preset_key``/``subject``/``stage``/``sections``

    全部换成非 ``classroom_quiz`` 默认值。用它做脏数据测试的基底，这样"回落判定" 只看
    ``sections == FALLBACK_SECTIONS`` 这类局部字段也测得出来：如果某条边界检查被误删，
    解析出来的设置会保留这份基底的非默认值，而不是巧合地和回落值长得一样
    （控制方 review：之前 ``_settings()`` 默认值本身就等于回落值，`subject`/`notice`
    单独超限的两个测试即使去掉对应检查也会"意外"通过）。
    """
    return _settings(
        preset_key=PaperPreset.ZHONGKAO_MATH,
        subject="英语",
        stage="high",
        columns=2,
        show_candidate_info=False,
        notice="非空注意事项",
        sections=(
            SectionSettings("s1", "选择题", (QuestionType.SINGLE,), Decimal("5")),
            SectionSettings("s2", "解答题", (QuestionType.ANSWER,), Decimal("10")),
        ),
    )


def _assert_fell_back_to_classroom_quiz(restored: PaperSettings) -> None:
    assert restored.preset_key == FALLBACK_PRESET
    assert restored.subject == "数学"
    assert restored.stage == "middle"
    assert restored.sections == FALLBACK_SECTIONS


def test_subject_over_20_chars_falls_back() -> None:
    stored = settings_to_stored(_non_fallback_settings())
    stored["subject"] = "英" * 21
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    _assert_fell_back_to_classroom_quiz(restored)


def test_whitespace_only_subject_falls_back() -> None:
    """控制方 review 发现的漏洞：trim 前长度合法（非空白字符数 ≥ 1 的检查用的是原始字符串），

    trim 后为空——``PaperSettingsIO.subject`` 是 ``strip_whitespace=True``，会在
    ``settings_to_io`` 里把这种设置拒成 Pydantic ``ValidationError``（未捕获时是 500）。
    """
    stored = settings_to_stored(_non_fallback_settings())
    stored["subject"] = "   "
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    _assert_fell_back_to_classroom_quiz(restored)
    settings_to_io(restored)  # 不抛


def test_notice_over_1000_chars_falls_back() -> None:
    stored = settings_to_stored(_non_fallback_settings())
    stored["notice"] = "写" * 1001
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    _assert_fell_back_to_classroom_quiz(restored)


def test_score_sequence_over_200_entries_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["sections"][0]["scoreSequence"] = [1.0] * 201  # type: ignore[index]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


def test_section_title_blank_after_trim_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["sections"][0]["title"] = "   "  # type: ignore[index]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


def test_section_title_is_trimmed() -> None:
    stored = settings_to_stored(_settings())
    stored["sections"][0]["title"] = "  选择题  "  # type: ignore[index]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections[0].title == "选择题"


def test_score_string_nan_falls_back_instead_of_raising() -> None:
    stored = settings_to_stored(_settings())
    stored["sections"][0]["defaultScore"] = "NaN"  # type: ignore[index]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


def test_score_string_infinity_falls_back_instead_of_raising() -> None:
    stored = settings_to_stored(_settings())
    stored["sections"][0]["defaultScore"] = "Infinity"  # type: ignore[index]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


# ── settings_to_io(settings_from_stored(x)) 必须永不抛（控制方 review） ────────────
#
# 这两者串起来正是 GET /papers/{id} 与打印数据两条读路径实际调用的组合
# （``jianti_adapters.papers.repository.paper_settings`` → ``jianti_api.paper_schemas.
# settings_to_io``）。``settings_from_stored`` 的宽容读取只要有一条边界比 ``PaperSettingsIO``
# 更宽松，这里就会以 Pydantic ``ValidationError``（未捕获时是 500）的方式炸出来——不能只在
# ``settings_from_stored`` 自己的单测里断言"沿用了回落值"，那测不出两者边界不对齐的问题
# （见 finding 2 的教训：``_settings()`` 的默认值本身恰好等于回落值，局部断言测不出漏洞）。


def _dirty_stored_variants() -> list[object]:
    base = settings_to_stored(_non_fallback_settings())

    def _with(**overrides: object) -> dict[str, Any]:
        variant = copy.deepcopy(base)
        variant.update(overrides)
        return variant

    def _with_section0(**overrides: object) -> dict[str, Any]:
        variant = copy.deepcopy(base)
        variant["sections"][0].update(overrides)  # type: ignore[index]
        return variant

    duplicate_ids = copy.deepcopy(base)
    duplicate_ids["sections"][1]["id"] = duplicate_ids["sections"][0]["id"]  # type: ignore[index]

    return [
        _with(subject="   "),  # 空白学科（trim 前长度合法）
        _with(subject="英" * 21),  # 学科超长
        _with(notice="写" * 1001),  # 注意事项超长
        _with_section0(title="   "),  # 板块标题 trim 后为空
        _with_section0(title=""),  # 板块标题本来就是空
        _with_section0(scoreSequence=[1.0] * 201),  # 分值序列超长
        _with_section0(defaultScore="NaN"),  # 分值字符串 NaN
        _with_section0(defaultScore="Infinity"),  # 分值字符串 Infinity
        duplicate_ids,  # 板块 id 重复
        _with(presetKey="not_a_real_preset"),  # 未知预设
        None,
        "garbage",
        [],
        42,
        True,
    ]


def test_settings_to_io_never_raises_on_dirty_stored_settings() -> None:
    for dirty in _dirty_stored_variants():
        restored = settings_from_stored(dirty, fallback_subject="数学", fallback_stage="middle")
        io = settings_to_io(restored)  # 必须不抛 ValidationError
        assert io.version == 1


# ── resolve_section ──────────────────────────────────────────────────


def test_resolve_section_returns_matching_id() -> None:
    settings = _settings(sections=FALLBACK_SECTIONS)
    assert resolve_section("subjective", settings) == "subjective"


def test_resolve_section_falls_back_to_first_section() -> None:
    settings = _settings(sections=FALLBACK_SECTIONS)
    assert resolve_section("does-not-exist", settings) == FALLBACK_SECTIONS[0].id


# ── 阶段 14 D3：presetVersion ─────────────────────────────────────────


def test_preset_version_roundtrips_and_is_stored_camel_case() -> None:
    settings = _settings(preset_version=3)
    stored = settings_to_stored(settings)
    assert stored["presetVersion"] == 3
    assert settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle").preset_version == 3


def test_missing_preset_version_reads_as_v1_without_falling_back() -> None:
    stored = settings_to_stored(_non_fallback_settings())
    del stored["presetVersion"]
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.preset_version == 1
    assert restored.preset_key == _non_fallback_settings().preset_key  # 没有因此整体回落


@pytest.mark.parametrize("bad", [None, 0, -2, "2", 1.5, True, [], {}])
def test_garbage_preset_version_reads_as_v1(bad: object) -> None:
    stored = settings_to_stored(_non_fallback_settings())
    stored["presetVersion"] = bad
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.preset_version == 1
    assert restored.preset_key == _non_fallback_settings().preset_key


def test_fallback_settings_use_v1() -> None:
    assert settings_from_stored({}, fallback_subject="数学", fallback_stage="middle").preset_version == 1
