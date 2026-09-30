"""试卷设置的存储态（``papers.settings`` JSONB）——纯数据，不含 Pydantic（docs/plan/12 R2）。

入参校验（长度、正则、分值步长……）在 ``jianti_api/paper_schemas.py``，走 Pydantic；这里只有
两件事：写入时把 ``PaperSettings`` 摊平成 camelCase 字典（``settings_to_stored``），读取时
**宽容地**把任意存储态字典解析回 ``PaperSettings``（``settings_from_stored``）——读到不合
v1 形状的旧数据（缺键、类型错、未知 ``presetKey``、板块 id 重复……）一律整体回落到
``classroom_quiz`` 的默认设置，而不是尝试挽救部分字段：半解析出来的设置比统一回落更危险
（教师会看到一份「有点对又有点不对」的试卷）。

题目顺序、分值、所属板块只存 ``paper_items``（``position``/``score``/``section_id``），不在
这里重复一份——这正是新系统与旧版最大的结构性差异（R2）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Final, Literal, cast

from jianti_domains.enums import QuestionType
from jianti_domains.papers.presets import FALLBACK_PRESET, PaperPreset
from jianti_domains.taxonomy import EDUCATION_STAGES, EducationStage

_SECTION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")

#: 存储态设置的版本号——只有这一个合法值，出现其他值一律当「不合 v1」回落。
_STORED_VERSION: Final = 1

#: 没有记录预设版本的旧试卷一律按 v1 渲染（阶段 14 D3，E4）。
DEFAULT_PRESET_VERSION: Final = 1


@dataclass(frozen=True)
class SectionSettings:
    id: str
    title: str
    accepted_types: tuple[QuestionType, ...]
    default_score: Decimal
    score_sequence: tuple[Decimal, ...] = ()


@dataclass(frozen=True)
class PaperSettings:
    preset_key: PaperPreset
    subject: str
    stage: EducationStage
    columns: Literal[1, 2]
    show_candidate_info: bool
    notice: str
    sections: tuple[SectionSettings, ...]
    #: 试卷创建时采用的预设版本（阶段 14 D3）。缺省 1 = 12 阶段内置常量；改预设只影响新建试卷。
    preset_version: int = DEFAULT_PRESET_VERSION


#: 课堂测试预设的默认板块（与前端 ``paper-presets.ts`` 的 ``classroom_quiz`` 一致，Task 7
#: 的 parity 黄金测试钉住）——回落时与全新建卷共用同一份默认值。
FALLBACK_SECTIONS: Final = (
    SectionSettings(
        "objective",
        "客观题",
        (QuestionType.SINGLE, QuestionType.MULTIPLE, QuestionType.FILL),
        Decimal(5),
    ),
    SectionSettings("subjective", "解答题", (QuestionType.ANSWER,), Decimal(10)),
)


class _StoredSettingsError(Exception):
    """``settings_from_stored`` 内部的统一失败哨兵——任何一步解析不通过都抛它，最外层

    捕获后整体回落；从不外泄到调用方（不是 ``JiantiError``：这不是一次业务拒绝，是「宽容
    读取」这条策略本身的实现细节）。
    """


#: 与 ``PaperSettingsIO``/``PaperSectionIO``（``jianti_api/paper_schemas.py``）逐字段对齐的
#: 上限——宽容读取不能比入参校验更宽松，否则合法写入之外还能读出一份「教师从没保存过、
#: 校验也通不过」的设置（控制方 review：subject > 20 字、notice > 1000 字、scoreSequence
#: > 200 条、板块标题 trim 之后为空，都必须在这里同样被拒绝、整体回落，见 R2）。
_SUBJECT_MAX_LENGTH: Final = 20
_NOTICE_MAX_LENGTH: Final = 1000
_SCORE_SEQUENCE_MAX_LENGTH: Final = 200


def _parse_score(raw: object) -> Decimal:
    if isinstance(raw, bool) or not isinstance(raw, int | float | str):
        raise _StoredSettingsError
    try:
        value = Decimal(str(raw))
    except InvalidOperation as exc:
        raise _StoredSettingsError from exc
    # ``Decimal("NaN")``/``Decimal("Infinity")`` 都不会触发上面的 InvalidOperation（它们是
    # 合法的 Decimal 字面量），但参与比较（``<=``）会——必须先判「有限」再比大小，否则一条
    # 存储态里的 ``"NaN"``/``"Infinity"`` 字符串会让这里直接抛出未捕获的 InvalidOperation（500），
    # 而不是按 R2 整体回落。
    if not value.is_finite():
        raise _StoredSettingsError
    if not (Decimal("0") <= value <= Decimal("100")):
        raise _StoredSettingsError
    doubled = value * 2
    if doubled != doubled.to_integral_value():
        raise _StoredSettingsError
    return value


def _parse_section(raw: object) -> SectionSettings:
    if not isinstance(raw, dict):
        raise _StoredSettingsError
    section_id = raw.get("id")
    if not isinstance(section_id, str) or not _SECTION_ID_RE.fullmatch(section_id):
        raise _StoredSettingsError
    title_raw = raw.get("title")
    if not isinstance(title_raw, str):
        raise _StoredSettingsError
    # ``PaperSectionIO.title`` 是 ``StringConstraints(strip_whitespace=True, min_length=1,
    # max_length=40)``——校验的是 trim 之后的长度，一个纯空白标题（trim 前长度合法）在入参
    # 侧会被 Pydantic 拒绝；宽容读取必须复现同一条边界，否则能读出一份教师从未能保存过的设置。
    title = title_raw.strip()
    if not (1 <= len(title) <= 40):
        raise _StoredSettingsError
    accepted_raw = raw.get("acceptedTypes")
    if not isinstance(accepted_raw, list) or not (1 <= len(accepted_raw) <= 4):
        raise _StoredSettingsError
    accepted: list[QuestionType] = []
    for item in accepted_raw:
        if not isinstance(item, str):
            raise _StoredSettingsError
        try:
            accepted.append(QuestionType(item))
        except ValueError as exc:
            raise _StoredSettingsError from exc
    if len(set(accepted)) != len(accepted):
        raise _StoredSettingsError
    default_score = _parse_score(raw.get("defaultScore"))
    sequence_raw = raw.get("scoreSequence", [])
    if not isinstance(sequence_raw, list) or len(sequence_raw) > _SCORE_SEQUENCE_MAX_LENGTH:
        raise _StoredSettingsError
    sequence = tuple(_parse_score(item) for item in sequence_raw)
    return SectionSettings(
        id=section_id,
        title=title,
        accepted_types=tuple(accepted),
        default_score=default_score,
        score_sequence=sequence,
    )


def _parse_preset_version(raw: object) -> int:
    """``presetVersion`` 是阶段 14 才加的可选字段：缺省、``null``、非正整数（含 bool）都当 v1，

    不因它整体回落——它只决定渲染用哪版样式，读不懂时用内置 v1 是最保守的选择。
    """
    if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 1:
        return raw
    return DEFAULT_PRESET_VERSION


def _fallback_settings(*, fallback_subject: str, fallback_stage: EducationStage) -> PaperSettings:
    return PaperSettings(
        preset_key=FALLBACK_PRESET,
        subject=fallback_subject,
        stage=fallback_stage,
        columns=1,
        show_candidate_info=True,
        notice="",
        sections=FALLBACK_SECTIONS,
    )


def settings_from_stored(
    raw: object, *, fallback_subject: str, fallback_stage: EducationStage
) -> PaperSettings:
    """宽容解析：合 v1 形状就用，不合（缺键、类型错、未知 ``presetKey``、板块 id 重复……）

    整体回落到 ``classroom_quiz`` 的默认设置（R2）。
    """
    try:
        if not isinstance(raw, dict):
            raise _StoredSettingsError
        if raw.get("version") != _STORED_VERSION:
            raise _StoredSettingsError
        preset_raw = raw.get("presetKey")
        if not isinstance(preset_raw, str):
            raise _StoredSettingsError
        try:
            preset_key = PaperPreset(preset_raw)
        except ValueError as exc:
            raise _StoredSettingsError from exc
        subject_raw = raw.get("subject")
        if not isinstance(subject_raw, str):
            raise _StoredSettingsError
        # ``PaperSettingsIO.subject`` 是 ``StringConstraints(strip_whitespace=True, min_length=1,
        # max_length=20)``——校验的是 trim 之后的长度；宽容读取必须复现同一条边界，否则一个纯空白
        # 学科（trim 前长度合法）会在 ``settings_to_io`` 里被 Pydantic 拒绝，变成未捕获的 500
        # （同 ``_parse_section`` 的 ``title`` 处理，理由一致）。
        subject = subject_raw.strip()
        if not (1 <= len(subject) <= _SUBJECT_MAX_LENGTH):
            raise _StoredSettingsError
        stage_raw = raw.get("stage")
        if not isinstance(stage_raw, str) or stage_raw not in EDUCATION_STAGES:
            raise _StoredSettingsError
        stage = stage_raw
        columns_raw = raw.get("columns")
        if (
            not isinstance(columns_raw, int)
            or isinstance(columns_raw, bool)
            or columns_raw not in (1, 2)
        ):
            raise _StoredSettingsError
        columns = cast(Literal[1, 2], columns_raw)
        show_candidate_info = raw.get("showCandidateInfo")
        if not isinstance(show_candidate_info, bool):
            raise _StoredSettingsError
        notice = raw.get("notice", "")
        if not isinstance(notice, str) or len(notice) > _NOTICE_MAX_LENGTH:
            raise _StoredSettingsError
        sections_raw = raw.get("sections")
        if not isinstance(sections_raw, list) or not (1 <= len(sections_raw) <= 12):
            raise _StoredSettingsError
        sections = tuple(_parse_section(item) for item in sections_raw)
        preset_version = _parse_preset_version(raw.get("presetVersion"))
        section_ids = [section.id for section in sections]
        if len(set(section_ids)) != len(section_ids):
            raise _StoredSettingsError
    except _StoredSettingsError:
        return _fallback_settings(fallback_subject=fallback_subject, fallback_stage=fallback_stage)
    return PaperSettings(
        preset_key=preset_key,
        subject=subject,
        stage=stage,
        columns=columns,
        show_candidate_info=show_candidate_info,
        notice=notice,
        sections=sections,
        preset_version=preset_version,
    )


def settings_to_stored(settings: PaperSettings) -> dict[str, object]:
    """摊平成 camelCase 字典，``version`` 恒为 1，``Decimal`` 一律转 ``float``（JSON number）。"""
    return {
        "version": _STORED_VERSION,
        "presetKey": settings.preset_key.value,
        "presetVersion": settings.preset_version,
        "subject": settings.subject,
        "stage": settings.stage,
        "columns": settings.columns,
        "showCandidateInfo": settings.show_candidate_info,
        "notice": settings.notice,
        "sections": [
            {
                "id": section.id,
                "title": section.title,
                "acceptedTypes": [item.value for item in section.accepted_types],
                "defaultScore": float(section.default_score),
                "scoreSequence": [float(item) for item in section.score_sequence],
            }
            for section in settings.sections
        ],
    }


def resolve_section(section_id: str, settings: PaperSettings) -> str:
    """``section_id`` 不在 ``settings.sections`` 里时归入第一个板块（R2）。"""
    for section in settings.sections:
        if section.id == section_id:
            return section_id
    return settings.sections[0].id
