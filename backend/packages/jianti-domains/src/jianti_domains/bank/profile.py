"""教师档案（地区 / 教材版本 / 任教年级）与变式可用标签（docs/rebuild/11 Task 7，R2）。

档案存租户级（``tenant_settings.preferred_*``，04 §2.6 把旧 ``app_settings`` 映射成租户级），缺省值照旧
``全国`` / ``人教版`` / ``[]``。校验照旧 ``app/api/teacher-profile/route.ts``，三条文案逐字保留；
可用标签照旧 ``lib/tag-catalog.ts::getTagCatalog``。纯函数，零 IO——读写 ``tenant_settings`` 与
``tag_catalog`` 在调用方。
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Final

from jianti_core.errors import ValidationError
from jianti_domains.bank.text_rules import js_length
from jianti_domains.taxonomy import ALL_GRADES, CHINA_REGIONS, EducationStage, contextual_preset_tags


@dataclass(frozen=True, slots=True)
class TeacherProfile:
    region: str
    textbook: str
    grades: tuple[str, ...]


DEFAULT_PROFILE: Final = TeacherProfile("全国", "人教版", ())

#: 旧实现 ``textbook.length > 32``——JS ``.length``（UTF-16 码元），用 ``js_length`` 数。
_MAX_TEXTBOOK_LENGTH: Final = 32
#: 旧实现 ``/[\u0000-\u001f]/``：只拦 C0 控制字符（``\x7f`` 放行，照旧）。
_CONTROL_CHARACTERS: Final = re.compile(r"[\x00-\x1f]")
_VALID_GRADES: Final = frozenset(ALL_GRADES)


def validate_teacher_profile(region: str, textbook: str, grades: Sequence[str]) -> TeacherProfile:
    """校验并规范化一份教师档案，不合法 → ``ValidationError``（文案照旧）。

    - 地区必须是 ``CHINA_REGIONS`` 之一（含哨兵值「全国」）→ 否则「地区选项无效」；
    - 教材 trim 后非空、≤ 32 个 UTF-16 码元、不含 ``\\x00-\\x1f`` → 否则「教材版本无效」；
    - 年级必须全部在 ``ALL_GRADES`` 里且不重复 → 否则「任教年级包含无效选项」（旧实现先滤掉无效项、去重，
      再比较长度——等价于「有一个无效或重复就拒」）；保留输入顺序。
    """
    if region not in CHINA_REGIONS:
        raise ValidationError("地区选项无效")
    trimmed = textbook.strip()
    if not trimmed or js_length(trimmed) > _MAX_TEXTBOOK_LENGTH or _CONTROL_CHARACTERS.search(trimmed):
        raise ValidationError("教材版本无效")
    unique = tuple(dict.fromkeys(grade for grade in grades if grade in _VALID_GRADES))
    if len(unique) != len(grades):
        raise ValidationError("任教年级包含无效选项")
    return TeacherProfile(region=region, textbook=trimmed, grades=unique)


def allowed_variation_tags(
    subject: str,
    stage: EducationStage,
    profile: TeacherProfile,
    custom: Iterable[str],
    retired: Iterable[str] = (),
) -> tuple[str, ...]:
    """变式生成时命题模型可选的标签：情境预置标签（``contextual_preset_tags``，含地区/教材标签）在前，
    再接本租户 ``tag_catalog`` 里该学科学段的自定义标签，保序去重（旧 ``getTagCatalog``：自定义里与预置
    重名的不再重复）。``custom`` 的顺序由调用方决定（旧实现 ``ORDER BY name``，按码点排好再传进来）。
    ``retired``（阶段 14 D2）：被运营/校管停用的标签名，从结果里去掉（题上已有的标签不受影响）。
    """
    presets = contextual_preset_tags(subject, stage, profile.region, profile.textbook)
    hidden = set(retired)
    return tuple(name for name in dict.fromkeys([*presets, *custom]) if name not in hidden)


__all__ = ["DEFAULT_PROFILE", "TeacherProfile", "allowed_variation_tags", "validate_teacher_profile"]
