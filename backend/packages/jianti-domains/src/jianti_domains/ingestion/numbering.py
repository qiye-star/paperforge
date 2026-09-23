"""按节题号报告——取代旧实现 ``lib/document-extraction.ts:186`` 的整卷连续性 ``throw``。

旧实现假设一份文档只有一条题号序列，必须从 1 连续到 N，缺一个号就整卷识题失败
（``throw new Error("整卷题号不连续，缺少第 X 题")``）。真实题库不是这样：``docs/rebuild/16``
§1.2 记录的 2020 年实测答案卷，题号是"英语 1..24,26（缺 25）→ 语文重排 1..18,20..24（缺 19）→
数学重排 1..11"——三次独立编号，每段各自有跳号。照旧实现，这份完全正常的试卷会一条都落不了库。

决策 18（``docs/rebuild/00-ROADMAP.md``）把"连续性"下放到节：题号只需要在它所属的
``ParsedSection`` 内唯一，跨节可以重复（同一份卷子的英语部分和数学部分都可以有"第 1 题"），
节内缺号只是诊断，不阻断入库。``jianti_domains.ingestion.integrity`` 已经在 04 阶段为落库后的
``document_section_integrity`` 视图实现了同一条决策（``SectionIntegrity.missing_numbers``、
``review_ready()`` 刻意不看节内缺号）——本模块是同一条决策在**落库前**（``ParsedQuestion`` 阶段）
的对应实现，两处算法必须一致，所以直接复用 ``integrity.is_valid_question_number``/
``missing_positive_numbers``，不重新实现题号合法性判断或缺号计算。

## 只抛两种异常，都不是缺号

``build_numbering_report`` 只在两种情况下抛 ``ExtractionProtocolError``：

1. ``accepted_total == 0``——一道有效题目都没有，说明识题彻底失败；
2. ``declared_total is not None and accepted_total != declared_total``——模型自报的
   ``questionCount``（meta 事件）与实际归一化后留下的题目数对不上，这是模型违反了"数出来多少题
   就该有多少题"这条协议约定，与"原卷本身跳号"是两件完全不同的事：前者说明这次识别本身不可信
   （retryable），后者是原卷的客观事实，教师确认一下就行。这条界限必须画在这里，不能把两者混在
   一起变成同一种失败。

节内缺号**不影响 ``status``**：04 阶段已经把"节内缺号"做成了一条独立的、不阻断
``review_ready()`` 的诊断通道（``integrity.section_gaps()``/``integrity_warnings()``）。这里的
``gaps`` 字段是同一份诊断信息在解析阶段的落地，供 ``extraction_runs.raw_json._pipeline`` 记录；
不应该再借着"缺号"去改任何题目的审核状态——那样会在审核页把同一件事报两遍，还会冤枉缺口两侧那些
完全正常的题目。
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import Any

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.ingestion.integrity import is_valid_question_number, missing_positive_numbers
from jianti_domains.ingestion.schema import ParsedQuestion, ParsedSection


@dataclass(frozen=True, slots=True)
class SectionNumberReport:
    """一个节内的题号统计。四个题号相关字段都是**首见顺序处理、按 int 值排序后**的快照——

    ``accepted``/``invalid``/``duplicates`` 都是原始字符串（合法题号本就不带前导零，无需重新
    格式化）；``gaps`` 是整数，直接来自 ``missing_positive_numbers``。

    非题目节（``is_question_section=False``）的四个字段恒为空元组——这个节整体不参与题号统计
    （见 ``build_numbering_report`` 的桶归属逻辑），即使模型误把某道题的 ``sectionLabel`` 写成了
    这个节的 label，那道题也不会出现在这里的任何字段里。
    """

    ordinal: int
    label: str
    is_question_section: bool
    accepted: tuple[str, ...]
    invalid: tuple[str, ...]
    duplicates: tuple[str, ...]
    gaps: tuple[int, ...]

    def as_diagnostics(self) -> dict[str, Any]:
        """camelCase 字典形状，供 ``NumberingReport.as_diagnostics()`` 拼装、以及

        ``extraction_runs.raw_json._pipeline.sections[]`` 直接落盘——出入参 camelCase 是
        ``backend/CLAUDE.md`` 的全局硬规则，诊断信息虽然不经过 API 层，但最终会被前端审核页
        原样读取展示，同一条规则一并适用。
        """
        return {
            "ordinal": self.ordinal,
            "label": self.label,
            "isQuestionSection": self.is_question_section,
            "accepted": list(self.accepted),
            "invalid": list(self.invalid),
            "duplicates": list(self.duplicates),
            "gaps": list(self.gaps),
        }


@dataclass(frozen=True, slots=True)
class NumberingReport:
    """一份文档的完整按节题号报告。``accepted_total`` 是所有题目节 ``accepted`` 长度之和

    （非题目节不计入，也不包含 ``invalid``/``duplicates``——那些本就没有被接受）；
    ``declared_total`` 原样保留调用方传入的值，供诊断展示"模型自报 vs 实际接受"的对照。
    """

    sections: tuple[SectionNumberReport, ...]
    accepted_total: int
    declared_total: int | None

    def as_diagnostics(self) -> dict[str, Any]:
        return {
            "declaredTotal": self.declared_total,
            "acceptedTotal": self.accepted_total,
            "sections": [section.as_diagnostics() for section in self.sections],
        }


def build_numbering_report(
    questions: list[ParsedQuestion] | tuple[ParsedQuestion, ...],
    sections: list[ParsedSection] | tuple[ParsedSection, ...],
    *,
    declared_total: int | None,
) -> NumberingReport:
    """按 ``section_label`` 分桶（桶序 = ``ParsedSection.ordinal``），每桶内部：

    1. **invalid**：题号不匹配 ``^[1-9]\\d*$``（``is_valid_question_number`` 为 False）；
    2. **duplicates**：合法题号里，节内第二次及以后出现的（重复的无效题号不重复计入 duplicates，
       它们已经进了 invalid——两个诊断桶不重叠）；
    3. **accepted**：合法且节内首见，按 ``int(number)`` 排序；
    4. **gaps**：``missing_positive_numbers(accepted, expected_maximum=None)``——与
       ``SectionIntegrity.missing_numbers`` 逐字同源，``expected_maximum`` 留 ``None`` 意味着
       上界取 ``accepted`` 里的最大值（``missing_positive_numbers`` 的 nullish 默认行为）。

    非题目节（``is_question_section=False``）整节跳过上面四步计算，四个字段恒为空元组，即使
    ``questions`` 里有题目的 ``section_label`` 恰好等于这个节的 label（模型误把正式题挂到了一个
    说明性节上）也不例外——那种情况下这些题目会被安静地排除在统计之外，既不计入 ``accepted``
    也不计入 ``invalid``/``duplicates``，更不会推高 ``accepted_total``。
    """
    buckets: dict[str, list[ParsedQuestion]] = defaultdict(list)
    for question in questions:
        buckets[question.section_label].append(question)

    section_reports: list[SectionNumberReport] = []
    accepted_total = 0
    for section in sorted(sections, key=lambda s: s.ordinal):
        if not section.is_question_section:
            section_reports.append(SectionNumberReport(
                ordinal=section.ordinal,
                label=section.label,
                is_question_section=False,
                accepted=(),
                invalid=(),
                duplicates=(),
                gaps=(),
            ))
            continue

        seen: set[str] = set()
        accepted: list[str] = []
        invalid: list[str] = []
        duplicates: list[str] = []
        for question in buckets.get(section.label, ()):
            number = question.number
            if not is_valid_question_number(number):
                invalid.append(number)
                continue
            if number in seen:
                duplicates.append(number)
                continue
            seen.add(number)
            accepted.append(number)

        accepted_sorted = tuple(sorted(accepted, key=int))
        gaps = tuple(missing_positive_numbers(list(accepted_sorted)))
        accepted_total += len(accepted_sorted)
        section_reports.append(SectionNumberReport(
            ordinal=section.ordinal,
            label=section.label,
            is_question_section=True,
            accepted=accepted_sorted,
            invalid=tuple(invalid),
            duplicates=tuple(duplicates),
            gaps=gaps,
        ))

    if accepted_total == 0:
        raise ExtractionProtocolError("识题结果没有任何合法题目", accepted_total=0)
    if declared_total is not None and accepted_total != declared_total:
        raise ExtractionProtocolError(
            f"模型自报题目总数 {declared_total} 与实际接受的 {accepted_total} 道不一致",
            declared_total=declared_total,
            accepted_total=accepted_total,
        )

    return NumberingReport(
        sections=tuple(section_reports),
        accepted_total=accepted_total,
        declared_total=declared_total,
    )
