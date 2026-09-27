"""变式规则层（docs/rebuild/11 §2.2）：候选校验、候选池筛选、独立审校解析。

逐行照搬旧 ``lib/question-variations.ts``（R11：图形引用正则、``count + 2`` 切片、长度按
UTF-16 码元即 ``text_rules.js_length`` 全部以旧实现为准），检查顺序与旧 JS 一致（错误取
第一处失败）：结构 → 题型 → 选项 > 8 → 每个选项的键/内容 → 选择题 ≥ 2 → 非选择题零选项 →
键重复（大小写不敏感）→ 内容重复（``text_compare.normalize_text``，R23）→ 题干 → 题干查重 →
标签 → 答案 → 解析 → never 模式有图 → 解析图 → 引用图却无图 → LaTeX 配平 → 变化说明。

与旧实现的两处有意差异：

1. ``validate_variations`` 接收**已解析**的候选对象序列（``raw: Sequence[object]``），不是
   JSON 字符串——JSON 解析（含代码围栏剥离、``invalid_json``）交给唯二两个字符串入口
   ``select_candidate_pool``/``apply_review``，``validate_variations`` 可以被候选池按单条
   （``count=1``）反复调用，也可以被审校按整批（``count=len(candidates)``）调用。
2. 审校「改没改」不再序列化比较（旧 JS ``JSON.stringify(a) !== JSON.stringify(b)``），改用
   ``ValidatedVariation``/``VariationOption`` frozen dataclass 的结构化逐字段相等
   （规格 §3.3 末尾建议）——语义相同，且不受 JSON 键序影响。

黄金测试见 ``tests/unit/test_variation_rules.py``（规格 §2.2 每行至少一条用例，逐条对照见
task-4-report.md）。
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from jianti_domains.bank.diagrams import DiagramError, parse_question_diagram
from jianti_domains.bank.text_rules import FIGURE_REFERENCE, balanced_math, js_length
from jianti_domains.text_compare import normalize_text

#: 规格 §2.2 + 全局约束的长度上限（旧 lib/question-variations.ts 逐个字面量）。
LIMITS: dict[str, int] = {
    "stem": 12000,
    "answer": 6000,
    "analysis": 12000,
    "option_content": 2000,
    "option_key": 4,
    "change_note": 300,
    "issue": 160,
}
MAX_OPTIONS = 8
MAX_TAGS = 3
MAX_ISSUES = 5
REVIEW_PASS_SCORE = 75

_DEFAULT_CHANGE_NOTE = "调整题目条件与设问方式"
#: 孤立代理项（不成对的 U+D800–U+DFFF）：``text_rules.js_length`` 用 ``surrogatepass`` 故意放行
#: 它们参与计数（JS ``String.length`` 对孤立代理项一样宽容），但落库字段仍要拒绝——UTF-8 无法
#: 编码孤立代理项，放它们过关会在持久化时才崩溃。与空字节一样，在 ``bounded_text`` 里当无效字符处理。
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


class VariationRuleError(Exception):
    """规则层校验失败。``rejected``：候选池存活不足时，把淘汰原因也带上（不只在消息里拼字符串）。"""

    def __init__(self, code: str, message: str, *, rejected: tuple[str, ...] = ()) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.rejected = rejected


def bounded_text(value: object, limit: int, *, required: bool = False) -> str:
    """旧 ``boundedText``：非字符串一律视为空串；必填校验、长度上限（``js_length``）、空字节、
    孤立代理项一起查。孤立代理项是本移植特有的加固（旧 JS 字符串本就不可能出现孤立代理项，
    这里的输入是 ``json.loads`` 解出来的 Python ``str``，模型输出可能带 ``\\ud800`` 这类值——
    ``js_length`` 用 ``surrogatepass`` 放行它们参与计数，但它们不是合法字符，落库前必须挡住。
    """
    text = value.strip() if isinstance(value, str) else ""
    if (required and not text) or js_length(text) > limit or "\x00" in text or _LONE_SURROGATE.search(text):
        raise VariationRuleError("field_invalid", "变式题字段不完整、包含无效字符或长度超限")
    return text


def _strip_fence(content: str) -> str:
    """剥掉可能包裹 JSON 的 ```/```json 代码围栏（旧实现对模型输出的容错）。"""
    return re.sub(r"\s*```$", "", re.sub(r"^```(?:json)?\s*", "", content.strip(), flags=re.IGNORECASE))


def _parse_json_object(content: str, *, invalid_message: str) -> dict[str, Any] | None:
    stripped = _strip_fence(content)
    try:
        parsed = json.loads(stripped)
    # 旧 JS `try { JSON.parse(...) } catch { throw ... }` 把**任何**解析失败都收成同一个
    # invalid_json；`json.JSONDecodeError` 只覆盖语法错误——`json.loads` 在数字字面量超过
    # 4300 位（Python 整数-字符串转换的位数上限）时抛纯 `ValueError`，深度嵌套时抛
    # `RecursionError`，两者都不是 `JSONDecodeError` 子类，裸接只会让它们冒出去变成未分类的
    # 500，而不是 Task 5 `_rules_or_reject` 能识别的 422 variation_rejected。
    except (ValueError, RecursionError) as err:
        raise VariationRuleError("invalid_json", invalid_message) from err
    return parsed if isinstance(parsed, dict) else None


def _integer_in_range(value: object, *, minimum: int, maximum: int) -> int | None:
    """旧 JS ``Number.isInteger(Number(value))`` 的窄化版本：与 ``diagrams._to_finite_float`` 同一个
    既有约定一致——排除 ``bool``（``int`` 子类）、接受可解析的非空数字字符串（旧
    ``Number(item.score)``/``Number(item.index)`` 都会先做这次隐式字符串转数字：
    ``"score": "90"``、``"index": "1"`` 在旧实现里合法，不能拒绝）。只接受恰好是整数的有限数值
    （JSON 里的 ``90.0``/``"90.0"`` 要能当 ``90`` 用——规格「``90.0`` 视为 ``90`` 通过」）。越界与
    非法数值统一返回 ``None``，由调用方决定错误码（两者在旧实现里就是同一条错误）。
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str) and value.strip():
        try:
            number = float(value)
        except ValueError:
            return None
    else:
        return None
    if not math.isfinite(number) or not number.is_integer():
        return None
    result = int(number)
    return result if minimum <= result <= maximum else None


@dataclass(frozen=True, slots=True)
class VariationOption:
    key: str
    content: str


@dataclass(frozen=True, slots=True)
class ValidatedVariation:
    type: str
    stem: str
    options: tuple[VariationOption, ...]
    answer: str
    analysis: str
    tags: tuple[str, ...]
    change_note: str
    diagram: dict[str, Any] | None

    def to_content_json(self) -> dict[str, Any]:
        """键序固定：type, stem, options, answer, analysis, tags, changeNote, diagram。"""
        return {
            "type": self.type,
            "stem": self.stem,
            "options": [{"key": option.key, "content": option.content} for option in self.options],
            "answer": self.answer,
            "analysis": self.analysis,
            "tags": list(self.tags),
            "changeNote": self.change_note,
            "diagram": self.diagram,
        }


@dataclass(frozen=True, slots=True)
class ReviewRecord:
    mode: str
    status: str
    score: int | None
    issues: tuple[str, ...]
    reviewer: str | None

    def to_json(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "status": self.status,
            "score": self.score,
            "issues": list(self.issues),
            "reviewer": self.reviewer,
        }


@dataclass(frozen=True, slots=True)
class RuleContext:
    source_type: str
    source_stem: str
    allowed_tags: tuple[str, ...]
    fallback_tags: tuple[str, ...]
    # None = 未指定（只有采用时复验——accept_variation_candidates 传 None——会用到）；
    # 按 auto 处理，且与 True 在规则上完全等价，包括「引用了图形却没给题图数据」一样拒绝
    # （diagram_missing）——不是"不强制要求出图"，那是 False（never）才有的豁免。
    allow_diagrams: bool | None


@dataclass(frozen=True, slots=True)
class CandidatePool:
    variations: list[ValidatedVariation]
    rejected: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class ReviewedBatch:
    variations: list[ValidatedVariation]
    reviews: list[ReviewRecord]


def validate_variations(raw: Sequence[object], *, count: int, rules: RuleContext) -> list[ValidatedVariation]:
    """校验并归一化 ``count`` 道变式候选；检查顺序与旧 JS 一致，错误取第一处失败。"""
    if len(raw) < count:
        raise VariationRuleError(
            "too_few_variations",
            f"模型仅返回 {len(raw)} 道有效候选，少于要求的 {count} 道，请重试",
        )

    allowed = set(rules.allowed_tags)
    fallback_tags = [tag for tag in rules.fallback_tags if tag in allowed][:MAX_TAGS]
    seen_stems = {normalize_text(rules.source_stem)}
    result: list[ValidatedVariation] = []

    for index, item_raw in enumerate(raw[:count]):
        n = index + 1
        value = item_raw if isinstance(item_raw, dict) else None
        if value is None:
            raise VariationRuleError("structure_invalid", f"模型返回的第 {n} 道变式题结构无效")

        # 题型：`value.type ?? sourceType`（只在缺省/null 时回落，空串不算缺省）。
        raw_type = value.get("type")
        type_value = rules.source_type if raw_type is None else str(raw_type)
        if type_value != rules.source_type:
            raise VariationRuleError("type_mismatch", f"第 {n} 道变式题的题型与原题不一致")

        raw_options = value.get("options")
        if isinstance(raw_options, list) and len(raw_options) > MAX_OPTIONS:
            raise VariationRuleError("too_many_options", f"第 {n} 道变式题选项超过 8 个")

        options: list[VariationOption] = []
        if isinstance(raw_options, list):
            for raw_option in raw_options:
                option_value = raw_option if isinstance(raw_option, dict) else {}
                key = bounded_text(option_value.get("key"), LIMITS["option_key"], required=True)
                content = bounded_text(option_value.get("content"), LIMITS["option_content"], required=True)
                options.append(VariationOption(key=key, content=content))

        is_choice = type_value in ("single", "multiple")
        if is_choice and len(options) < 2:
            raise VariationRuleError("choice_needs_options", f"第 {n} 道选择题缺少有效选项")
        if not is_choice and options:
            raise VariationRuleError("non_choice_has_options", f"第 {n} 道非选择题不应包含选项")

        if len({option.key.upper() for option in options}) != len(options):
            raise VariationRuleError("duplicate_option_key", f"第 {n} 道变式题包含重复选项序号")
        if len({normalize_text(option.content) for option in options}) != len(options):
            raise VariationRuleError("duplicate_option_content", f"第 {n} 道变式题包含重复选项内容")

        stem = bounded_text(value.get("stem"), LIMITS["stem"], required=True)
        stem_key = normalize_text(stem)
        if not stem_key or stem_key in seen_stems:
            raise VariationRuleError("duplicate_stem", f"第 {n} 道变式题与原题或其他变式重复")
        seen_stems.add(stem_key)

        raw_tags = value.get("tags")
        if isinstance(raw_tags, list):
            deduped: list[str] = []
            for tag in raw_tags:
                tag_text = str(tag)
                if tag_text in allowed and tag_text not in deduped:
                    deduped.append(tag_text)
            tags = deduped[:MAX_TAGS]
        else:
            tags = list(fallback_tags)
        if not tags:
            tags = list(fallback_tags)

        answer = bounded_text(value.get("answer"), LIMITS["answer"], required=True)
        analysis = bounded_text(value.get("analysis"), LIMITS["analysis"], required=True)

        raw_diagram = value.get("diagram")
        if rules.allow_diagrams is False and raw_diagram is not None:
            raise VariationRuleError("diagram_forbidden", f"第 {n} 道变式题在“无需题图”模式下返回了题图")
        try:
            diagram = None if rules.allow_diagrams is False else parse_question_diagram(raw_diagram)
        except DiagramError as err:
            raise VariationRuleError("diagram_invalid", str(err)) from err
        if not diagram and FIGURE_REFERENCE.search(stem):
            raise VariationRuleError(
                "diagram_missing", f"第 {n} 道变式题引用了题图，但没有返回可渲染的题图数据"
            )

        texts = [stem, answer, analysis, *(option.content for option in options)]
        if not all(balanced_math(text) for text in texts):
            raise VariationRuleError("unbalanced_math", f"第 {n} 道变式题包含未闭合的 LaTeX 数学分隔符")

        change_note = bounded_text(value.get("changeNote"), LIMITS["change_note"]) or _DEFAULT_CHANGE_NOTE

        result.append(
            ValidatedVariation(
                type=type_value,
                stem=stem,
                options=tuple(options),
                answer=answer,
                analysis=analysis,
                tags=tuple(tags),
                change_note=change_note,
                diagram=diagram,
            )
        )
    return result


def select_candidate_pool(content: str, *, target_count: int, rules: RuleContext) -> CandidatePool:
    """旧 ``parseVariationCandidatePool``：逐条校验 ``raw[: target_count + 2]``，坏的记淘汰原因，
    池内重复也算淘汰；存活数不足 ``target_count`` 整批拒绝，消息与 ``.rejected`` 都带前两条原因。
    """
    root = _parse_json_object(content, invalid_message="生成 Agent 没有返回有效 JSON")
    raw_variations = root.get("variations") if root is not None else None
    candidates_raw = raw_variations[: target_count + 2] if isinstance(raw_variations, list) else []

    accepted: list[ValidatedVariation] = []
    rejected: list[str] = []
    seen: set[str] = set()
    for index, item in enumerate(candidates_raw):
        try:
            (candidate,) = validate_variations([item], count=1, rules=rules)
            key = normalize_text(candidate.stem)
            if key in seen:
                raise VariationRuleError("duplicate_stem", "与本批其他候选题重复")
            seen.add(key)
            accepted.append(candidate)
        except (VariationRuleError, DiagramError) as err:
            message = err.message if isinstance(err, VariationRuleError) else str(err)
            rejected.append(f"候选 {index + 1}：{message}")

    if len(accepted) < target_count:
        reasons = "；".join(rejected[:2])
        raise VariationRuleError(
            "too_few_candidates",
            f"生成 Agent 返回 {len(accepted)} 道合格候选，少于要求的 {target_count} 道。{reasons}",
            rejected=tuple(rejected),
        )
    return CandidatePool(variations=accepted[:target_count], rejected=tuple(rejected))


def apply_review(
    content: str,
    *,
    candidates: Sequence[ValidatedVariation],
    rules: RuleContext,
    reviewer: str,
) -> ReviewedBatch:
    """旧 ``parseVariationReviewContent``：审校结果必须逐题对齐候选、分数达标才入库线；审校模型
    改写内容一样要过 ``validate_variations``（题型被改会在这一步整批拒绝，见 type_mismatch）。
    """
    root = _parse_json_object(content, invalid_message="审校 Agent 没有返回有效 JSON")
    raw_reviews_value = root.get("reviews") if root is not None else None
    raw_reviews = raw_reviews_value if isinstance(raw_reviews_value, list) else []
    if len(raw_reviews) != len(candidates):
        raise VariationRuleError(
            "review_count_mismatch",
            f"审校 Agent 返回 {len(raw_reviews)} 条结果，与 {len(candidates)} 道候选题不一致",
        )

    by_index: dict[int, tuple[object, str, int, tuple[str, ...]]] = {}
    for position, raw in enumerate(raw_reviews):
        item = raw if isinstance(raw, dict) else None
        if item is None:
            raise VariationRuleError("review_entry_invalid", f"第 {position + 1} 条审校结果结构无效")

        index = _integer_in_range(item.get("index"), minimum=1, maximum=len(candidates))
        if index is None or index in by_index:
            raise VariationRuleError("review_index_invalid", "审校 Agent 返回了重复或越界的题目序号")

        verdict = str(item.get("verdict"))
        if verdict not in ("pass", "revise"):
            raise VariationRuleError("review_verdict_invalid", f"第 {index} 道题的审校结论无效")

        score = _integer_in_range(item.get("score"), minimum=0, maximum=100)
        if score is None:
            raise VariationRuleError("review_score_invalid", f"第 {index} 道题的审校分数无效")
        if score < REVIEW_PASS_SCORE:
            raise VariationRuleError(
                "review_below_threshold",
                f"第 {index} 道题审校后仅 {score} 分，未达到 {REVIEW_PASS_SCORE} 分入库线",
            )

        raw_issues = item.get("issues")
        if not isinstance(raw_issues, list) or len(raw_issues) > MAX_ISSUES:
            raise VariationRuleError("review_issues_invalid", f"第 {index} 道题的审校问题列表无效")
        issues = tuple(bounded_text(issue, LIMITS["issue"], required=True) for issue in raw_issues)

        final_variation = item.get("finalVariation")
        if final_variation is None:
            raise VariationRuleError("review_final_variation_missing", f"第 {index} 道题缺少审校后的最终版本")

        by_index[index] = (final_variation, "revised" if verdict == "revise" else "passed", score, issues)

    ordered = [by_index[i + 1] for i in range(len(candidates))]
    variations = validate_variations([entry[0] for entry in ordered], count=len(candidates), rules=rules)

    reviews: list[ReviewRecord] = []
    for candidate, variation, entry in zip(candidates, variations, ordered, strict=True):
        _, status, score, issues = entry
        changed = candidate != variation
        reviews.append(
            ReviewRecord(
                mode="multi_agent",
                status="revised" if status == "revised" or changed else "passed",
                score=score,
                issues=issues,
                reviewer=reviewer,
            )
        )
    return ReviewedBatch(variations=variations, reviews=reviews)


def rules_passed_review() -> ReviewRecord:
    """quick 模式（单通道、无独立审校）固定回执：跳过分数与问题列表。"""
    return ReviewRecord(mode="rules", status="rules_passed", score=None, issues=(), reviewer=None)


def parse_stored_review(value: object) -> ReviewRecord:
    """校验落库/包里携带的审校记录（旧 ``lib/question-package-format.ts`` 的 ``variationReview``
    校验）：拒绝伪造的越界评分、非法 mode/status、超量问题列表。
    """
    item = value if isinstance(value, dict) else None
    if item is None:
        raise VariationRuleError("stored_review_invalid", "变式审校记录无效")

    mode = str(item.get("mode"))
    status = str(item.get("status"))
    if mode not in ("rules", "multi_agent") or status not in ("rules_passed", "passed", "revised"):
        raise VariationRuleError("stored_review_invalid", "变式审校记录无效")

    raw_score = item.get("score")
    score: int | None
    if raw_score is None:
        score = None
    else:
        score = _integer_in_range(raw_score, minimum=0, maximum=100)
        if score is None:
            raise VariationRuleError("stored_review_invalid", "变式审校记录无效")

    raw_issues = item.get("issues")
    if not isinstance(raw_issues, list) or len(raw_issues) > MAX_ISSUES:
        raise VariationRuleError("stored_review_invalid", "变式审校记录无效")
    issues = tuple(bounded_text(issue, LIMITS["issue"], required=True) for issue in raw_issues)

    raw_reviewer = item.get("reviewer")
    reviewer = bounded_text(raw_reviewer, 100) or None if isinstance(raw_reviewer, str) else None

    return ReviewRecord(mode=mode, status=status, score=score, issues=issues, reviewer=reviewer)
