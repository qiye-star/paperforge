"""校验清单——08b 第二阶段：把路径 A 的 ``ParseResult`` 转换成视觉核实用的
「已知题目清单」（manifest）。

## 为什么需要这一层

真实基准测试（对 5 份真实答案卷、两个模型档位的真实调用）发现：视觉整卷抽取协议里
「先自报 questionCount，再逐题流式输出，两者必须精确相等」这条自洽性校验高频失败——
4/5 文档稳定触发，换更强的模型复现出完全相同的失败结构，说明问题不在模型能力，而在
协议设计本身：要求模型对一份 20+ 页、多学科的卷子在真正开始逐题输出之前就给出精确
计数，这件事本身就不可靠。

新协议把"数一遍有多少题"这件事整个从视觉的职责里拿走——路径 A 的确定性解析已经知道
有几道题、分别是第几节第几题，这份清单就是把这个已知信息序列化成视觉核实时要对照的
条目列表。视觉不再自己数、自己分节，只需要对清单里每一条回应「确认无误 / 纠正某些
字段 / 页面上确实看不到」，另外可以上报清单之外真实存在的题（`extra`）。视觉的回应
引用的是这里发出去的 `manifest_id`，不是它自己重新发明的标识符——这是消除"自报总数
与实际数对不上"这类协议失败的关键：根本不存在一个需要视觉自己维护、又必须和实际
输出精确对齐的全局计数。

## `manifest_id` 为什么这样生成

从 `(节序号, 题号)` 确定性生成——不依赖视觉输出反推、不用 UUID：
1. 确定性：同一份 `ParseResult` 任何时候构造出的清单，同一道题的 id 永远相同，方便
   跨次调用/重试对照诊断日志。
2. 人类可读：出错时（比如引用了不存在的 id）日志里能直接看出"第几节第几题"，不需要
   反查一个不透明的 UUID 才知道是哪道题。
3. 与 `crossvalidate.py::question_match_key()` 的"节+题号"配对键是同一个理念的两种
   表达——旧协议靠字符串精确匹配"猜"两条路径说的是不是同一道题，新协议直接把这个
   配对关系写进 id 本身，消除了"两条路径各自独立生造一个标签，字面对不上号"这类
   匹配脆弱性（见 `crossvalidate.question_match_key()` 自己的 docstring）。
"""

from __future__ import annotations

from dataclasses import dataclass

from jianti_domains.ingestion.schema import ParsedQuestion, ParseResult


def manifest_id_for(section_ordinal: int, number: str) -> str:
    """确定性生成一个清单条目 id——格式 ``s{节序号}-q{题号}``。"""
    return f"s{section_ordinal}-q{number}"


@dataclass(frozen=True, slots=True)
class ManifestItem:
    """清单里的一条——路径 A 已经解析出的一道题，等待视觉核实。

    ``page_numbers`` 取自 ``question.source_pages``（题目/选项实际出现的全部原卷
    页码，见 ``schema.ParsedQuestion`` 的字段说明）——这是"应该看哪几页图片来核实
    这道题"的最准确信号，比只取 ``question.page_number``（题目开始的那一页）更完整，
    跨页题目需要看多张图才能核实。``source_pages`` 为空（理论上不该发生，见路径 A
    自己的解析逻辑）时退化成只含 ``question.page_number`` 的单元组，不留一个空清单
    条目——"要看哪一页"这件事不能是空的。
    """

    manifest_id: str
    section_label: str
    number: str
    page_numbers: tuple[int, ...]
    question: ParsedQuestion


@dataclass(frozen=True, slots=True)
class VerificationManifest:
    """一份文档的完整核实清单——保持 ``parse_result.questions`` 的原始顺序（节的
    出现顺序、节内题号出现顺序），供 `build_verify_user_text()` 按这个顺序把清单
    写进提示词。
    """

    items: tuple[ManifestItem, ...]


def find_manifest_item(manifest: VerificationManifest, manifest_id: str) -> ManifestItem | None:
    """按 id 查一条清单条目——找不到（视觉引用了一个清单里没有的 id，协议违约）时
    返回 ``None``，调用方（`stream_parser.py`/`service.py`）据此判定为硬失败，见
    `numbering.py::build_verification_report()`。
    """
    return next((item for item in manifest.items if item.manifest_id == manifest_id), None)


def build_manifest(parse_result: ParseResult) -> VerificationManifest:
    """把路径 A 的 ``ParseResult`` 转换成 ``VerificationManifest``——每道题一个稳定 id。

    ``section_ordinal`` 从 ``parse_result.sections`` 按 ``label`` 反查（``ParsedQuestion.
    section_label`` 与产出它的那个 ``ParsedSection.label`` 是同一个字符串，来自路径 A
    自己的解析逻辑——见 `parseQuestions.ts::parseQuestionsInSectionText` 的调用方式）。
    查不到（结构上不应该发生：一道题的 `section_label` 一定来自某个真实存在的节）时
    退化成 0——`manifest_id_for` 只要求一个整数，不追求在这种防御性场景下也保持语义
    正确，只求不抛异常、不产出一个会跟真实节序号撞车的值（真实节序号从 1 开始）。

    ``(节序号, 题号)`` 在真实数据上不总是唯一——决策 18「题号在节内唯一」是路径 A
    解析逻辑自己遵守的约定，但原卷本身偶尔就是印错的：真实实测 `2024答案.pdf`
    数学部分，原卷自己印的题号顺序就是 5、6、**3**、7——"3" 是原卷的编号错误，
    路径 A 逐字转录、如实保留了这个错误，不应该在这里悄悄"纠正"成别的数字。如果
    对撞的两道题共用同一个 `manifest_id`，视觉核实时会分不清自己在核实哪一条，
    两条回应都指向同一个 id，会被 `numbering.build_verification_report()`
    判定成"同一个 id 被核实了不止一次"、整卷识别报废重试——真实基准测试
    （08b 第二阶段）复测时确认命中过这个场景。这里按出现顺序给同一个 base id 的
    第二次及以后的出现追加 `-dup{n}` 后缀消歧，保证 manifest 内部 id 恒唯一；
    `ManifestItem.number` 仍然是路径 A 转录的原始（错误）题号，供审核页原样展示，
    不受这个消歧影响。
    """
    section_ordinal_by_label = {section.label: section.ordinal for section in parse_result.sections}
    occurrence_by_base_id: dict[str, int] = {}

    def _unique_manifest_id(base_id: str) -> str:
        occurrence = occurrence_by_base_id.get(base_id, 0)
        occurrence_by_base_id[base_id] = occurrence + 1
        return base_id if occurrence == 0 else f"{base_id}-dup{occurrence + 1}"

    items = tuple(
        ManifestItem(
            manifest_id=_unique_manifest_id(
                manifest_id_for(section_ordinal_by_label.get(question.section_label, 0), question.number)
            ),
            section_label=question.section_label,
            number=question.number,
            page_numbers=question.source_pages or (question.page_number,),
            question=question,
        )
        for question in parse_result.questions
    )
    return VerificationManifest(items=items)
