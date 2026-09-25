"""降级判定——docs/rebuild/08b §八：这是"适配大部分 PDF 题库"的关键，全部自动判定，
教师无需选择。降级后的行为与 08 阶段（纯视觉单路）现状完全一致，不会比现在更差。

文档给出 4 种降级情况，分成两类，分别对应本模块的两组导出函数：

1. **整份文档要不要放弃路径 A**（``should_degrade_to_vision_single``）——无文字层
   （扫描件）、文字层质量差（题号命中密度低、乱码字符占比高）这两行，都是"路径 A
   这条路径本身不可信，索性整份退回纯视觉"的文档级判定。
2. **单张候选图片走哪种提取来源**（``resolve_image_source``）——矢量图（没有对应的
   ``paintImageXObject``）、整页扫描（单图面积 > 页面 80%）这两行，都是"这张/这页图片
   不适合按 XObject 坐标直接提取，退回渲染裁剪"的图片级判定，与文档级降级是否发生
   无关（即便路径 A 整体可信，个别图片仍可能需要这条兜底）。

两组函数都不看任何"是不是第一次遇到这种文档"之类的历史状态——纯函数，输入完全决定
输出，与调用者是初次识别还是重跑识别无关。
"""

from __future__ import annotations

import unicodedata
from typing import Final

from jianti_domains.enums import AssetSource

#: 判定"无文字层（扫描件）"的字符数下限——低于这个数就当作没有可用文字层，不是"这份
#: 文档恰好文字很少"。08b 文档 §八原文口径，未见异议留待真实数据反证前先按文档执行。
_MIN_TEXT_LENGTH: Final = 100

#: 题号命中密度下限（每页至少 0.3 个）——低于此值说明路径 A 的题号切分基本没有切出
#: 有效结构，不该继续信任它的解析结果。
_MIN_QUESTION_HIT_DENSITY: Final = 0.3

#: 乱码字符占比上限——超过此值说明文字层本身已经损坏（常见于加密/扫描 PDF 的文字层
#: 是残缺 OCR 或字体映射错乱产生的乱码），不是真实可读文本。
_MAX_GARBLED_RATIO: Final = 0.2

#: 单图片面积占页面面积的上限——超过此值判定为"整页扫描"，即使这张图确实来自一个
#: 真实的 paintImageXObject，也不值得按坐标裁剪：整页本来就是一张图，裁剪结果和整页
#: 渲染图没有实质差别，还平白多一次容易出错的坐标换算。
_FULL_PAGE_SCAN_AREA_RATIO: Final = 0.8

#: 明确不算乱码的空白字符——换行、制表符、全角空格都是正常排版产物，不应计入乱码统计。
_EXPECTED_WHITESPACE: Final = frozenset({"\n", "\r", "\t", " ", "　"})

#: unicodedata 分类里判定为"不可打印/不应出现在正常文字层里"的类别：Cc 控制字符、
#: Co 私用区、Cs 代理项（成对代理没有正确组合时残留的半个代理项）、Cn 未分配码位。
_GARBLED_CATEGORIES: Final = frozenset({"Cc", "Co", "Cs", "Cn"})


def _is_garbled_char(ch: str) -> bool:
    if ch in _EXPECTED_WHITESPACE:
        return False
    return ch == "�" or unicodedata.category(ch) in _GARBLED_CATEGORIES


def garbled_character_ratio(text: str) -> float:
    """文字层里乱码字符的占比，``0.0``（干净）到 ``1.0``（全是乱码）。空字符串视为干净。"""
    if not text:
        return 0.0
    garbled = sum(1 for ch in text if _is_garbled_char(ch))
    return garbled / len(text)


def should_degrade_to_vision_single(*, text: str, page_count: int, question_count: int) -> bool:
    """整份文档要不要放弃路径 A、退回纯视觉单路（``ExtractionAgreement.VISION_SINGLE``）。

    ``question_count`` 是路径 A 自己解析出的题目数——用它而不是视觉路径的题目数，是因为
    这个判定必须在视觉调用发起之前就做出（路径 A 的解析结果决定要不要把文字层/图片候选
    塞进视觉提示词，见 08b 文档 §5）；如果视觉还没跑，就没有视觉侧的题目数可用。

    ``page_count <= 0``（不应该发生，但没有页面就没有任何可信的密度分母）与文字长度、
    命中密度、乱码占比中任意一条不达标，都直接判定降级——四选一即降级，不需要多条同时
    满足。
    """
    if page_count <= 0:
        return True
    if len(text) < _MIN_TEXT_LENGTH:
        return True
    if (question_count / page_count) < _MIN_QUESTION_HIT_DENSITY:
        return True
    if garbled_character_ratio(text) > _MAX_GARBLED_RATIO:
        return True
    return False


def is_full_page_scan(image_area_ratio: float) -> bool:
    """单张图片的面积占页面面积的比例是否超过整页扫描的判定阈值。"""
    return image_area_ratio > _FULL_PAGE_SCAN_AREA_RATIO


def resolve_image_source(*, has_xobject: bool, image_area_ratio: float) -> AssetSource:
    """一张候选图片最终应该按哪种来源提取。

    ``has_xobject``：路径 A 在这张图对应的坐标范围内，是否找到了一个真实的
    ``paintImageXObject``/``paintInlineImageXObject`` 操作——没有就是矢量图（用线条/
    路径画出来的图形，PDF 里根本不存在可以直接导出的位图），只能退回渲染裁剪。

    ``image_area_ratio``：这张图（不管是不是矢量图）占所在页面面积的比例——即使确实有
    XObject，只要面积超过整页扫描阈值（``is_full_page_scan``），也判定为"这整页其实就是
    一张扫描图"，不值得按坐标裁剪，同样退回渲染裁剪。

    两个条件任一成立即退回 ``RENDERED_CROP``——与 08 阶段现状完全一致（08 阶段所有题图
    恒为 ``RENDERED_CROP``，因为那时候还没有路径 A）；只有两个条件都不成立，才真正享受
    决策 19 的收益：从 PDF XObject 直接提取精确坐标与原始像素。
    """
    if not has_xobject or is_full_page_scan(image_area_ratio):
        return AssetSource.RENDERED_CROP
    return AssetSource.PDF_XOBJECT
