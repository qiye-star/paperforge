"""``PaperTemplateIn``/``PaperTemplateOut``：我的模板（D4/R22）的出入参模型。

只表示教师自建（``kind = custom``）模板——四个内置预设是前端冻结数据，从不经过这里。

``TemplateSectionIO`` 与 ``jianti_api.paper_schemas.PaperSectionIO``（Task 2，并行任务）
校验规则逐字段相同（context.md §4.2）：id ``^[A-Za-z0-9_-]{1,40}$``、title 1..40（trim）、
acceptedTypes 1..4 个不重复的 ``QuestionType``、defaultScore/scoreSequence 各元素
``0 ≤ x ≤ 100`` 步长 0.5（拒绝 NaN/inf）、scoreSequence ≤ 200 项。按控制者裁定，这里独立
定义一份而不是互相 import（两个任务并行、互不依赖），代价是校验代码在两个模块里重复一份，
留给控制者之后统一收敛到 ``paper_schemas.PaperSectionIO``。
"""

from __future__ import annotations

import math
from datetime import datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field, field_validator

from jianti_api.schemas import CamelModel
from jianti_core.errors import ValidationError as DomainValidationError
from jianti_domains.enums import QuestionType
from jianti_domains.papers.items import check_score
from jianti_domains.papers.presets import PaperPreset
from jianti_domains.taxonomy import EducationStage

#: 板块 id 的正则、板块数量与分值序列长度上限——与 ``jianti_domains.papers.settings``
#: 里那份宽容解析用的常量同值，但这里独立声明（见模块 docstring 的重复说明）。
_SECTION_ID_PATTERN = r"^[A-Za-z0-9_-]{1,40}$"
_MAX_SECTIONS = 12
_MAX_SCORE_SEQUENCE = 200


def _validate_score(value: float) -> float:
    """``0 ≤ value ≤ 100``，步长 0.5，拒绝 ``NaN``/``inf``——复用

    ``jianti_domains.papers.items.check_score`` 的判定，避免两套分值规则各自实现走偏。
    """
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError("score must be a number")
    if math.isnan(value) or math.isinf(value):
        raise ValueError("score must be finite")
    try:
        check_score(Decimal(str(value)))
    except DomainValidationError as exc:
        raise ValueError("score out of range") from exc
    return value


class TemplateSectionIO(CamelModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(pattern=_SECTION_ID_PATTERN)
    title: str
    accepted_types: list[QuestionType]
    default_score: float
    score_sequence: list[float] = Field(default_factory=list)

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        trimmed = value.strip()
        if not (1 <= len(trimmed) <= 40):
            raise ValueError("title must be 1..40 chars after trim")
        return trimmed

    @field_validator("accepted_types")
    @classmethod
    def _check_accepted_types(cls, value: list[QuestionType]) -> list[QuestionType]:
        if not (1 <= len(value) <= 4):
            raise ValueError("acceptedTypes must have 1..4 items")
        if len(set(value)) != len(value):
            raise ValueError("acceptedTypes must not repeat")
        return value

    @field_validator("default_score")
    @classmethod
    def _check_default_score(cls, value: float) -> float:
        return _validate_score(value)

    @field_validator("score_sequence")
    @classmethod
    def _check_score_sequence(cls, value: list[float]) -> list[float]:
        if len(value) > _MAX_SCORE_SEQUENCE:
            raise ValueError("scoreSequence must have at most 200 items")
        return [_validate_score(item) for item in value]


class PaperTemplateAdjustablesIO(CamelModel):
    model_config = ConfigDict(extra="forbid")

    columns: Literal[1, 2]
    show_candidate_info: bool
    notice: str = ""
    sections: list[TemplateSectionIO]

    @field_validator("notice")
    @classmethod
    def _check_notice(cls, value: str) -> str:
        if len(value) > 1000:
            raise ValueError("notice must be at most 1000 chars")
        return value

    @field_validator("sections")
    @classmethod
    def _check_sections(cls, value: list[TemplateSectionIO]) -> list[TemplateSectionIO]:
        if not (1 <= len(value) <= _MAX_SECTIONS):
            raise ValueError("sections must have 1..12 items")
        ids = [section.id for section in value]
        if len(set(ids)) != len(ids):
            raise ValueError("section ids must not repeat")
        return value


class PaperTemplateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    subject: str
    stage: EducationStage
    preset_key: PaperPreset
    adjustables: PaperTemplateAdjustablesIO

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        trimmed = value.strip()
        if not (1 <= len(trimmed) <= 60):
            raise ValueError("name must be 1..60 chars after trim")
        return trimmed

    @field_validator("subject")
    @classmethod
    def _check_subject(cls, value: str) -> str:
        if not (1 <= len(value) <= 20):
            raise ValueError("subject must be 1..20 chars")
        return value


class PaperTemplateOut(PaperTemplateIn):
    id: UUID
    created_at: datetime
    updated_at: datetime
