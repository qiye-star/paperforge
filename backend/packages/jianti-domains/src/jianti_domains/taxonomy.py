"""学段/学科与预置标签——docs/rebuild/10d §四（决策 28）。

逐字移植自前端 ``frontend/packages/domain/src/education-taxonomy.ts``（那一份又逐字移植自旧系统
``lib/education-taxonomy.ts``）。前后端各持一份：前端用它给审核台/题库的标签输入框出候选，
后端用它给识题后的「标签分类」调用出词表、并播种平台租户的 ``tag_catalog``。
``tests/unit/test_taxonomy_parity.py`` 直接解析那份 TS 源码比对，任何一边改了另一边没改都会红。

放在 ``jianti_domains`` 顶层而不是 ``bank/``：识题（``ingestion``）要用它出词表，而六个领域
子包互不 import（``domain-isolation`` 契约）；顶层兄弟模块六个领域都能合法 import，与
``storage_keys.py`` 同一个理由。只移植后端用得到的部分（学段、学科、年级→学段、预置标签），
地区/教材表留在前端。

docs/rebuild/11（教师端·题库与变式）第一次需要地区/年级/教材版本/情境标签在**后端**校验
（``/bank/profile`` 的 region/textbook/grades、变式生成时限定可用标签），这四项因此从
「只移植后端用得到的部分」升级为「后端也要有」，一并补齐（``CHINA_REGIONS``/
``GRADES_BY_STAGE``/``ALL_GRADES``/``textbook_editions``/``contextual_preset_tags``），
同样逐字对照 TS 源码、由 ``test_taxonomy_parity.py`` 钉住。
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

#: 35 个地区，顺序与前端 ``chinaRegions`` 一致（含 4 个直辖市、23 个省、5 个自治区、2 个特别行政区、
#: 台湾，以及首位的哨兵值 ``全国``）。``全国`` 是「未特别限定地区」，``contextual_preset_tags`` 与
#: 前端教师档案都把它当「不生成地区标签」处理，见该函数。
CHINA_REGIONS: Final[tuple[str, ...]] = (
    "全国", "北京", "天津", "河北", "山西", "内蒙古", "辽宁", "吉林", "黑龙江",
    "上海", "江苏", "浙江", "安徽", "福建", "江西", "山东", "河南", "湖北", "湖南",
    "广东", "广西", "海南", "重庆", "四川", "贵州", "云南", "西藏", "陕西", "甘肃",
    "青海", "宁夏", "新疆", "香港", "澳门", "台湾",
)

#: 与前端 ``gradesByStage`` 一致：学段 → 该学段的年级列表（各 6/3/3 个）。
GRADES_BY_STAGE: Final[dict[EducationStage, tuple[str, ...]]] = {
    "primary": ("一年级", "二年级", "三年级", "四年级", "五年级", "六年级"),
    "middle": ("七年级", "八年级", "九年级"),
    "high": ("高一", "高二", "高三"),
}

#: 三个学段的年级铺平成一个 12 项元组，按 ``EDUCATION_STAGES`` 的学段顺序（小学→初中→高中）。
#: 前端没有对应的单一常量（各处直接引用 ``gradesByStage`` 或按 ``educationStages`` 遍历），
#: 这里给一个方便后端教师档案校验（``preferred_grades``）直接做成员测试的扁平列表。
ALL_GRADES: Final[tuple[str, ...]] = tuple(
    grade for stage in EDUCATION_STAGES for grade in GRADES_BY_STAGE[stage]
)

#: 前端 ``commonTextbookEditions``：学科没有专属教材表时的兜底候选。
_COMMON_TEXTBOOK_EDITIONS: Final[tuple[str, ...]] = ("人教版", "北师大版", "苏教版")

#: 前端 ``textbookBySubject``：按学科给出的教材版本候选（``Partial`` —— 不是每个学科都在这里，
#: 没有的走 ``_COMMON_TEXTBOOK_EDITIONS``）。
_TEXTBOOK_BY_SUBJECT: Final[dict[str, tuple[str, ...]]] = {
    "数学": ("人教A版", "人教B版", "北师大版", "苏教版", "沪教版", "浙教版", "华师大版", "冀教版", "青岛版"),
    "语文": ("国家统编版", "人教版"),
    "英语": ("人教PEP版", "外研版", "译林版", "沪教牛津版", "冀教版", "北京版"),
    "物理": ("人教版", "沪科版", "苏科版", "教科版", "粤沪版"),
    "化学": ("人教版", "鲁教版", "沪教版"),
    "生物": ("人教版", "济南版", "苏教版", "北师大版"),
    "科学": ("教科版", "浙教版", "苏教版", "华师大版"),
    "历史": ("国家统编版", "人教版"),
    "地理": ("人教版", "湘教版", "中图版", "商务星球版"),
    "道德与法治": ("国家统编版", "人教版"),
}

_MATH_EDITION_RE: Final = re.compile(r"^人教[AB]版$")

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


def textbook_editions(subject: str, stage: EducationStage = "middle") -> tuple[str, ...]:
    """与前端 ``textbookEditions`` 一致：未知学科按数学处理；数学学科在非高中学段把「人教A版/
    人教B版」合并展示成「人教版」（义务教育阶段人教版数学不区分 A/B 版，那是高中的分法）；
    末尾恒定追加「其他版本」，保序去重。"""
    safe_subject = subject if subject in SUBJECTS else "数学"
    editions = _TEXTBOOK_BY_SUBJECT.get(safe_subject, _COMMON_TEXTBOOK_EDITIONS)
    if safe_subject == "数学" and stage != "high":
        stage_editions: tuple[str, ...] = (
            "人教版",
            *(edition for edition in editions if not _MATH_EDITION_RE.match(edition)),
        )
    else:
        stage_editions = editions
    return tuple(dict.fromkeys([*stage_editions, "其他版本"]))


def contextual_preset_tags(
    subject: str,
    stage: EducationStage,
    region: str | None = None,
    textbook: str | None = None,
) -> tuple[str, ...]:
    """与前端 ``contextualPresetTags`` 一致：变式生成限定可用标签时喂给命题模型的完整词表——

    预置标签（``preset_tags``）→ 课程标准标签（按学段二选一）→ 地区标签（``region`` 非空且不是
    「全国」才加）→ 教材标签（``textbook`` 非空且不是「其他版本」才加），保序去重。
    """
    names = [
        *preset_tags(subject, stage),
        "课程标准·高中" if stage == "high" else "课程标准·义务教育",
    ]
    if region and region != "全国":
        names.append(f"地区·{region}")
    if textbook and textbook != "其他版本":
        names.append(f"教材·{textbook}")
    return tuple(dict.fromkeys(names))


__all__ = [
    "ALL_GRADES",
    "CHINA_REGIONS",
    "EDUCATION_STAGES",
    "GRADES_BY_STAGE",
    "SUBJECTS",
    "EducationStage",
    "contextual_preset_tags",
    "is_subject",
    "preset_tags",
    "stage_from_grade",
    "textbook_editions",
]
