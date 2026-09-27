"""题库检索的纯逻辑部分（docs/rebuild/11 Task 7，R4/R5/R18）：哨兵值、``LIKE`` 转义、学段 → 年级匹配式。

SQL 在 ``jianti_adapters.bank.search_repository``，这里只放与数据库无关、单测能直接钉住的几条规则：

- ``UNSET``：分面「未设置」桶的筛选值——``grade``/``region``/``textbook`` 取这个值时匹配 ``IS NULL OR = ''``
  （分面把 ``NULL`` 与空串合成一个桶，筛选必须能点回同一批题，R5）；
- ``UNFILED``：「未分类」文件夹（``folder_id IS NULL``），不是一个真实的文件夹 id；
- 两个哨兵值与前端 ``frontend/apps/teacher/src/features/bank/bankFilters.ts`` 的同名常量逐字一致。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from jianti_domains.taxonomy import EducationStage

UNSET: Final = "__unset__"
UNFILED: Final = "unfiled"


def escape_like(value: str) -> str:
    """转义 ``LIKE`` 的三个特殊字符（``\\`` ``%`` ``_``），配 ``ESCAPE '\\'`` 使用。

    检索词里的 ``%`` 因此当字面量。与旧 ``likePattern`` 同一条规则
    （``value.replace(/([%_\\\\])/g, "\\\\$1")``）。这里分三次替换，**反斜杠必须最先**——
    否则给 ``%`` 补上的那个反斜杠会被再转义一次，``%`` 又变回通配符。两端的 ``%`` 由调用方加。
    """
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


@dataclass(frozen=True, slots=True)
class GradePatterns:
    """学段筛选拼出的年级条件（都是子串）：``any_of`` 非空时须含其中之一，``none_of`` 一个都不能含。"""

    any_of: tuple[str, ...] = ()
    none_of: tuple[str, ...] = ()


_STAGE_PATTERNS: Final[dict[EducationStage, GradePatterns]] = {
    # 旧 ``lib/question-repository.ts:312``：小学 = 不含「初/高/七/八/九」。
    "primary": GradePatterns(none_of=("初", "高", "七", "八", "九")),
    # :313：初中 = 含「初/七/八/九」之一。
    "middle": GradePatterns(any_of=("初", "七", "八", "九")),
    # :314：高中 = 含「高一/高二/高三/高中」之一。
    "high": GradePatterns(any_of=("高一", "高二", "高三", "高中")),
}


def stage_grade_patterns(stage: EducationStage) -> GradePatterns:
    """学段 → 年级匹配式（照旧 ``lib/question-repository.ts:312-314``）。

    年级为空（``NULL`` 或空串）的题在任何学段里都显示（R5）——那一条由仓储在这组条件之外单独加
    ``OR``，不在这里表达：旧实现的 ``NOT LIKE`` 遇到 ``NULL`` 得 ``NULL``，会让这些题在所有学段里都看不见。
    """
    return _STAGE_PATTERNS[stage]


__all__ = ["UNFILED", "UNSET", "GradePatterns", "escape_like", "stage_grade_patterns"]
