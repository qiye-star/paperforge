"""试卷版式预设的键集合（docs/plan/12 全局约束「预设 4 套」+ R1）。

真正的样式数据源在前端 ``@jianti/domain``（``paper-presets.ts`` 的冻结 ``PaperStyle`` +
默认板块 + 注意事项 + 考生信息字段，R1）——后端只用这个枚举校验 ``presetKey`` 是否合法，
不知道、也不需要知道任何排版数值。两边键集合的一致性由
``tests/unit/test_paper_preset_parity.py``（Task 7）解析 TS 源码钉住。
"""

from __future__ import annotations

from enum import StrEnum
from typing import Final


class PaperPreset(StrEnum):
    ZHONGKAO_MATH = "zhongkao_math"
    GAOKAO_MATH = "gaokao_math"
    DAILY_HOMEWORK = "daily_homework"
    CLASSROOM_QUIZ = "classroom_quiz"


#: 读到不合法的存储态设置时回落到的预设（R2：课堂测试是最朴素的默认版式）。
FALLBACK_PRESET: Final = PaperPreset.CLASSROOM_QUIZ

__all__ = ["FALLBACK_PRESET", "PaperPreset"]
