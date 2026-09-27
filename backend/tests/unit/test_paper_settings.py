"""``jianti_domains.papers.settings``：``PaperSettings`` 的存储态往返与宽容读取（docs/plan/12 R2）。"""

from __future__ import annotations

from decimal import Decimal
from typing import Any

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


def test_subject_over_20_chars_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["subject"] = "数" * 21
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


def test_notice_over_1000_chars_falls_back() -> None:
    stored = settings_to_stored(_settings())
    stored["notice"] = "写" * 1001
    restored = settings_from_stored(stored, fallback_subject="数学", fallback_stage="middle")
    assert restored.sections == FALLBACK_SECTIONS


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


# ── resolve_section ──────────────────────────────────────────────────


def test_resolve_section_returns_matching_id() -> None:
    settings = _settings(sections=FALLBACK_SECTIONS)
    assert resolve_section("subjective", settings) == "subjective"


def test_resolve_section_falls_back_to_first_section() -> None:
    settings = _settings(sections=FALLBACK_SECTIONS)
    assert resolve_section("does-not-exist", settings) == FALLBACK_SECTIONS[0].id
