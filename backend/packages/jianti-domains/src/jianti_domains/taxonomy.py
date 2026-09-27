"""学段/学科与预置标签——docs/rebuild/10d §四（决策 28）。

逐字移植自前端 ``frontend/packages/domain/src/education-taxonomy.ts``（那一份又逐字移植自旧系统
``lib/education-taxonomy.ts``）。前后端各持一份：前端用它给审核台/题库的标签输入框出候选，
后端用它给识题后的「标签分类」调用出词表、并播种平台租户的 ``tag_catalog``。
``tests/unit/test_taxonomy_parity.py`` 直接解析那份 TS 源码比对，任何一边改了另一边没改都会红。

放在 ``jianti_domains`` 顶层而不是 ``bank/``：识题（``ingestion``）要用它出词表，而六个领域
子包互不 import（``domain-isolation`` 契约）；顶层兄弟模块六个领域都能合法 import，与
``storage_keys.py`` 同一个理由。只移植后端用得到的部分（学段、学科、年级→学段、预置标签），
地区/教材表留在前端。
"""

from __future__ import annotations

import re
from typing import Final, Literal

EducationStage = Literal["primary", "middle", "high"]

EDUCATION_STAGES: Final[tuple[EducationStage, ...]] = ("primary", "middle", "high")

#: 10 个学科，顺序与前端 ``subjects`` 一致——分类调用的学科枚举就是这 10 个。
SUBJECTS: Final[tuple[str, ...]] = (
    "数学",
    "语文",
    "英语",
    "物理",
    "化学",
    "生物",
    "科学",
    "历史",
    "地理",
    "道德与法治",
)

_COMMON_BY_SUBJECT: Final[dict[str, tuple[str, ...]]] = {
    "数学": ("数与式", "方程与不等式", "函数", "几何", "统计与概率", "综合应用"),
    "语文": ("字词基础", "语言运用", "古诗文", "现代文阅读", "写作", "综合性学习"),
    "英语": ("词汇", "语法", "听力", "完形填空", "阅读理解", "写作"),
    "物理": ("力学", "热学", "声学", "光学", "电磁学", "实验探究"),
    "化学": ("物质构成", "化学用语", "化学反应", "实验探究", "计算", "化学与生活"),
    "生物": ("细胞", "生物体结构", "遗传与进化", "稳态与调节", "生态", "实验探究"),
    "科学": ("生命科学", "物质科学", "地球与宇宙", "技术与工程", "科学探究"),
    "历史": ("中国古代史", "中国近现代史", "世界古代史", "世界近现代史", "史料实证", "综合探究"),
    "地理": ("地球与地图", "自然地理", "人文地理", "区域地理", "地理实践力", "综合分析"),
    "道德与法治": ("道德修养", "法治观念", "健全人格", "责任意识", "政治认同", "材料分析"),
}

_STAGE_SPECIFIC: Final[dict[str, dict[EducationStage, tuple[str, ...]]]] = {
    "数学": {
        "primary": (
            "整数与小数", "分数与百分数", "四则运算", "简易方程", "图形与测量",
            "位置与方向", "统计图表", "可能性", "解决问题",
        ),
        "middle": (
            "实数", "整式与分式", "一次方程与不等式", "二次方程", "一次函数", "反比例函数",
            "二次函数", "三角形", "四边形", "圆", "相似", "锐角三角比", "统计", "概率", "几何证明",
        ),
        "high": (
            "集合与逻辑", "函数性质", "指数对数", "三角函数", "平面向量", "数列",
            "立体几何", "解析几何", "概率统计", "导数", "复数", "计数原理",
        ),
    },
    "语文": {
        "primary": ("拼音", "识字写字", "词句积累", "古诗积累", "记叙文阅读", "习作"),
        "middle": ("文言文阅读", "古诗词鉴赏", "说明文阅读", "议论文阅读", "名著阅读", "记叙文写作"),
        "high": (
            "论述类文本", "文学类文本", "实用类文本", "文言文", "古代诗歌", "语言文字运用", "材料作文",
        ),
    },
    "英语": {
        "primary": ("字母与语音", "核心词汇", "基础句型", "情景交际", "短文阅读", "看图写话"),
        "middle": ("时态语态", "非谓语动词", "从句", "完形填空", "任务型阅读", "书面表达"),
        "high": ("语法填空", "完形填空", "阅读理解", "七选五", "应用文写作", "读后续写"),
    },
}

_PRIMARY_GRADE_RE: Final = re.compile(r"小学|一|二|三|四|五|六")
_SECONDARY_MARK_RE: Final = re.compile(r"初|高")
_HIGH_GRADE_RE: Final = re.compile(r"高中|高一|高二|高三")


def stage_from_grade(grade: str | None) -> EducationStage:
    """与前端 ``stageFromGrade`` 逐条一致。

    空 → 初中；含一~六/小学且不含初/高 → 小学；高中/高一~高三 → 高中；其余 → 初中。
    """
    if not grade:
        return "middle"
    if _PRIMARY_GRADE_RE.search(grade) and not _SECONDARY_MARK_RE.search(grade):
        return "primary"
    if _HIGH_GRADE_RE.search(grade):
        return "high"
    return "middle"


def is_subject(value: object) -> bool:
    return isinstance(value, str) and value in SUBJECTS


def preset_tags(subject: str, stage: EducationStage) -> tuple[str, ...]:
    """与前端 ``presetTags`` 一致：未知学科按数学处理；通用标签在前、学段专属在后，保序去重。"""
    safe_subject = subject if subject in SUBJECTS else "数学"
    specific = _STAGE_SPECIFIC.get(safe_subject, {}).get(stage, ())
    names = [*_COMMON_BY_SUBJECT[safe_subject], *specific]
    return tuple(dict.fromkeys(names))


__all__ = [
    "EDUCATION_STAGES",
    "SUBJECTS",
    "EducationStage",
    "is_subject",
    "preset_tags",
    "stage_from_grade",
]
