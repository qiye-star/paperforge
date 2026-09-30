"""试卷版式预设「定义」的严格形状（阶段 14 D3，E4）。

一份定义 = 前端 ``@jianti/domain`` 的 ``PaperPreset`` 去掉 ``key``（``key`` 是
``paper_preset_versions`` 的独立列）：展示名、说明、``PaperStyle``（``paper-style.ts`` 全部字段）、
``compact``、默认注意事项、考生信息字段、默认板块。运营新建/编辑草稿时，请求体必须逐字段符合这个
形状——**未知键、缺键、类型/取值不对一律拒绝**（不是宽容读取：运营写入的定义要被教师端直接拿去
排版，宁可当场拒绝也不让半残定义进库）。

数值字段接受 int 或 float（JSON number），保持前端 ``number`` 语义；不做钳位，只拒绝 NaN/无穷。
键名 camelCase，与前端逐字对齐（``populate_by_name`` 关闭：只认 camelCase，不认 snake_case）。

前后端一致性由 ``tests/unit/test_paper_preset_v1_json.py`` 钉住：``preset_v1.json`` 必须能通过本模型，
且本模型的 style 字段集合必须等于 ``paper-style.ts`` 的 ``PaperStyle`` 类型字段集合。
"""

from __future__ import annotations

from typing import Annotated, Any, Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints
from pydantic.alias_generators import to_camel

from jianti_domains.enums import QuestionType

_Float = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_Num = StrictInt | _Float
_Text = Annotated[str, StringConstraints(max_length=500)]
_Weight = Literal[400, 500, 700]


class _StrictCamel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=False, extra="forbid")


class PaperStyleDefinition(_StrictCamel):
    """``paper-style.ts::PaperStyle``，字段与顺序逐一对应。"""

    page_size: Literal["A4", "A3"]
    orientation: Literal["portrait", "landscape"]
    columns: Literal[1, 2]
    margin_top: _Num
    margin_right: _Num
    margin_bottom: _Num
    margin_left: _Num
    body_font: _Text
    body_size: _Num
    line_height: _Num
    letter_spacing: _Num
    title_font: _Text
    title_size: _Num
    title_weight: _Weight
    title_letter_spacing: _Num
    title_line_height: _Num
    title_margin_bottom: _Num
    title_italic: StrictBool
    title_underline: StrictBool
    subtitle_size: _Num
    subtitle_weight: _Weight
    subtitle_letter_spacing: _Num
    section_title_size: _Num
    section_title_weight: _Weight
    section_heading_gap: _Num
    section_heading_padding: _Num
    section_divider: Literal["none", "single"]
    title_align: Literal["left", "center", "right"]
    header_style: Literal["exam", "classic", "minimal", "none"]
    header_divider: Literal["none", "single", "double"]
    header_bottom_spacing: _Num
    header_label: _Text
    info_style: Literal["line", "boxed"]
    candidate_info_size: _Num
    candidate_info_gap: _Num
    notice_style: Literal["boxed", "plain", "hidden"]
    notice_margin_top: _Num
    notice_margin_bottom: _Num
    show_binding_line: StrictBool
    binding_text: _Text
    question_gap: _Num
    section_gap: _Num
    question_number_style: Literal["decimal", "parenthesized", "chinese"]
    question_number_size: _Num
    question_indent: _Num
    option_columns: Literal[1, 2, 4]
    score_style: Literal["inline", "right", "hidden"]
    footer_text: _Text
    show_page_number: StrictBool


class PresetSectionDefinition(_StrictCamel):
    id: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,40}$")]
    title: Annotated[str, StringConstraints(min_length=1, max_length=40)]
    accepted_types: Annotated[list[QuestionType], Field(min_length=1, max_length=4)]
    default_score: Annotated[_Num, Field(ge=0, le=100)]
    score_sequence: Annotated[list[Annotated[_Num, Field(ge=0, le=100)]], Field(max_length=200)]


class PaperPresetDefinition(_StrictCamel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
    description: Annotated[str, StringConstraints(max_length=200)]
    style: PaperStyleDefinition
    compact: StrictBool
    notice: Annotated[str, StringConstraints(max_length=1000)]
    info_fields: Annotated[
        list[Annotated[str, StringConstraints(min_length=1, max_length=20)]], Field(max_length=8)
    ]
    sections: Annotated[list[PresetSectionDefinition], Field(min_length=1, max_length=12)]

    def to_stored(self) -> dict[str, Any]:
        """落库形态（camelCase，保持 int/float 原样）。"""
        return self.model_dump(mode="json", by_alias=True)

    @classmethod
    def from_stored(cls, raw: object) -> Self:
        return cls.model_validate(raw)


#: 定义里 ``style`` 的 camelCase 键集合——测试用它对照 ``paper-style.ts``。
STYLE_KEYS: Final[frozenset[str]] = frozenset(
    field.alias or name for name, field in PaperStyleDefinition.model_fields.items()
)

__all__ = ["STYLE_KEYS", "PaperPresetDefinition", "PaperStyleDefinition", "PresetSectionDefinition"]
