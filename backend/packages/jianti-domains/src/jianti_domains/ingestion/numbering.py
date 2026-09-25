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

## 08b 第二阶段：清单驱动核实协议下的完整性校验（新增，不改上面的 ``build_numbering_report()``）

旧协议的 ``declared_total != accepted_total`` 检查存在的理由是"模型自报的总数不可信、
必须跟实际数对上"——但真实基准测试证明这条自洽性要求本身就是新协议要消除的失败模式
（见 ``manifest.py``/``crossvalidate.py`` 模块 docstring）。新协议下路径 A 的清单本身
就是"应该有几道题"的权威来源，视觉不再自报总数，因此**不存在"数量对不上"这件事**——
``build_verification_report()`` 的硬失败条件换成了真正的协议违约：视觉引用了清单里
不存在的 ``manifest_id``（幻觉出一个 id），或者对同一个 ``manifest_id`` 核实了不止
一次（重复回应）。清单条目从未被回应**不是**协议违约——它只是意味着这道题要退化成
``TEXT_ONLY``（见 ``crossvalidate.py`` 模块 docstring），由 `service.py` 复用
``_ingest_text_only_questions`` 同一条落库路径处理，不在这里报错。
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.ingestion.crossvalidate import VerifyAction
from jianti_domains.ingestion.integrity import is_valid_question_number, missing_positive_numbers
from jianti_domains.ingestion.manifest import VerificationManifest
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


# ── 08b 第二阶段：清单驱动核实协议 ────────────────────────────────


@dataclass(frozen=True, slots=True)
class VerificationReport:
    """一份文档在新协议下的完整核实结果——四个 id 元组两两不相交，并集等于
    ``manifest_size``（``confirmed``/``corrected``/``not_visible`` 的并集是"被回应过
    的"，加上 ``unresponded`` 就是清单全体）。``extra_count`` 是视觉上报的清单外新题
    数量，不追踪具体是哪些（那些题目本身已经在 ``service.py`` 落库时按
    ``ExtractionAgreement.VISION_ONLY`` 处理，这里只统计数量供诊断展示）。
    """

    manifest_size: int
    confirmed: tuple[str, ...]
    corrected: tuple[str, ...]
    not_visible: tuple[str, ...]
    unresponded: tuple[str, ...]
    extra_count: int

    def as_diagnostics(self) -> dict[str, Any]:
        return {
            "manifestSize": self.manifest_size,
            "confirmed": list(self.confirmed),
            "corrected": list(self.corrected),
            "notVisible": list(self.not_visible),
            "unresponded": list(self.unresponded),
            "extraCount": self.extra_count,
        }


def build_verification_report(
    manifest: VerificationManifest,
    responses: Sequence[tuple[str, VerifyAction]],
    *,
    extra_count: int,
) -> VerificationReport:
    """按清单条目分类核实结果——见模块 docstring「08b 第二阶段」一节。

    ``responses`` 必须是**原始顺序的 (manifest_id, action) 序列**，不是
    ``dict``/``Mapping``——字典会在两次核实同一个 id 时静默覆盖掉前一次，让"重复核实"
    这个协议违约在传进来之前就已经丢失了证据。调用方（``service.py``）应该在每收到
    一个 ``VerifyRecord`` 时就 append 一条，不要自己先去重。

    只在两种情况下抛 ``ExtractionProtocolError``，都是真正的协议违约（呼应
    ``build_numbering_report`` 的"只抛两种异常"设计，但换成了新协议下真正需要拦截的
    两种）：

    1. ``manifest_id`` 引用了清单里不存在的条目——视觉幻觉出一个 id；
    2. 同一个 ``manifest_id`` 出现了不止一次——视觉对同一条目核实了两次。

    清单为空且没有任何 ``extra`` 上报（``extra_count == 0``）时，等同于
    ``build_numbering_report`` 的 ``accepted_total == 0``——这次识别没有产出任何合法
    内容，同样判定为失败。
    """
    known_ids = {item.manifest_id for item in manifest.items}
    seen_ids: set[str] = set()
    confirmed: list[str] = []
    corrected: list[str] = []
    not_visible: list[str] = []

    for manifest_id, action in responses:
        if manifest_id not in known_ids:
            raise ExtractionProtocolError(
                f"视觉核实结果引用了清单里不存在的 manifest_id：{manifest_id}",
                manifest_id=manifest_id,
            )
        if manifest_id in seen_ids:
            raise ExtractionProtocolError(
                f"清单条目 {manifest_id} 被核实了不止一次", manifest_id=manifest_id
            )
        seen_ids.add(manifest_id)

        if action is VerifyAction.CONFIRM:
            confirmed.append(manifest_id)
        elif action is VerifyAction.CORRECT:
            corrected.append(manifest_id)
        else:
            not_visible.append(manifest_id)

    if len(manifest.items) == 0 and extra_count == 0:
        raise ExtractionProtocolError("识题结果没有任何合法题目", accepted_total=0)

    unresponded = tuple(item.manifest_id for item in manifest.items if item.manifest_id not in seen_ids)

    return VerificationReport(
        manifest_size=len(manifest.items),
        confirmed=tuple(confirmed),
        corrected=tuple(corrected),
        not_visible=tuple(not_visible),
        unresponded=unresponded,
        extra_count=extra_count,
    )
