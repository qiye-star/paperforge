"""双 Agent 变式工作流编排（docs/rebuild/11 §2.1，纯逻辑零 IO）。

``run_variation_workflow`` 是旧 ``lib/variation-workflow.ts::runVariationWorkflow`` 的移植：命题
Agent 生成 → 规则层筛出候选池 → （``quick`` 模式到此为止）→ 独立审校 Agent → 规则层再校验一次
审校结果。模型调用一律走 ``jianti_domains.ports.ModelPort.complete()``（R16），本模块不认识
HTTP、数据库或存储——喂图片（``sourceImages`` 的裁剪/读取/体积校验）、判定原题是否在题库里
（``ineligibility_reason`` 的输入）都由调用方（``jianti_adapters``/``jianti_api``）算好再传进来。

``ineligibility_reason`` 与 ``summarize_outcome`` 是本模块另外两个独立的纯函数：前者是生成端点
前置校验的判定表（R25：题库口径 = ``approved`` 且文档 ``complete``，由调用方算好 ``in_bank`` 传入，
本函数不查库）；后者把一次工作流的结果压成 ``§4.2 VariationRunOut.workflow`` 的 snake_case 键，
供调用方连同运行状态一起写进 ``variation_runs.result_json``。
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Any, Final
from uuid import UUID

from jianti_core.errors import VariationRejectedError
from jianti_domains.bank.variation_prompts import (
    GENERATOR_SYSTEM,
    REVIEWER_SYSTEM,
    PromptSource,
    generation_prompt,
    review_prompt,
)
from jianti_domains.bank.variation_rules import (
    ReviewRecord,
    RuleContext,
    ValidatedVariation,
    VariationRuleError,
    apply_review,
    rules_passed_review,
    select_candidate_pool,
)
from jianti_domains.enums import VariationDiagramMode, VariationQualityMode, VariationRunStatus
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelImage,
    ResolvedModelProfile,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelPort

#: 合成文档（变式采用后写入的题目所属文档）的 MIME 类型，供后续任务（文档列表过滤、审核台
#: 排除）识别——不是真实上传的 PDF。
GENERATED_DOCUMENT_MIME: Final[str] = "application/x-jianti-generated"

#: 全局约束「僵尸运行」：``generating``/``validating``/``reviewing`` 且 ``updated_at`` 早于本值
#: 之前 → 判定为 ``failed``（R17，供 GET 运行详情/按幂等键查询时顺带清理）。
STALE_RUN_AFTER: Final[timedelta] = timedelta(minutes=15)


def ineligibility_reason(
    *,
    in_bank: bool,
    needs_human_review: bool | None,
    is_variation: bool,
    answer_status: str,
) -> str | None:
    """生成端点前置校验的判定表（§4.3 ``variation_source_ineligible.extra.reason`` 的前四种）。

    判定顺序固定（先者优先，命中即返回，不再看后面的条件）：

    1. ``in_bank=False``——未入库（``status`` 不是 ``approved``）或所属文档未 ``complete``
       （R25：「在题库里」= 两者同时成立，由调用方算好传入，本函数不重复判定）→ ``not_approved``。
    2. ``needs_human_review`` 为 ``True`` 或 ``None``（未知即当作待复核处理，不放行）→ ``needs_review``。
    3. 这道题本身就是变式题（``is_variation_question`` 的结果）→ ``is_variation``。
    4. ``answer_status == "missing"``（无答案不能生成变式，审校 Agent 无从核对）→ ``answer_missing``。

    四条都不命中 → ``None``（可以生成）。题图数量/格式/大小三条（``too_many_images`` 等）不在这里，
    那三条要读文件字节，由调用方在拿到图片后另行判定。
    """
    if not in_bank:
        return "not_approved"
    if needs_human_review is None or needs_human_review:
        return "needs_review"
    if is_variation:
        return "is_variation"
    if answer_status == "missing":
        return "answer_missing"
    return None


@dataclass(frozen=True, slots=True)
class VariationParams:
    """一次生成请求的教学参数（§4.4 冻结接口）。``difficulty`` 是裸字符串不是枚举——

    ``variation_prompts.VARIATION_DIFFICULTY_LABELS`` 按字符串键取标签，且 API 层校验
    （``difficulty ∈ easier|similar|harder|mixed``）已经保证了取值范围，这里不重复定义
    第二个"合法难度"的真相来源。
    """

    count: int
    difficulty: str
    focus: str
    instructions: str
    quality_mode: VariationQualityMode
    diagram_mode: VariationDiagramMode


@dataclass(frozen=True, slots=True)
class VariationOutcome:
    """一次工作流跑完的结果：候选题 + 逐题审校记录 + 命题/审校模型的可追溯信息。

    ``rejected``：候选池阶段被淘汰的候选及原因（``select_candidate_pool`` 的
    ``CandidatePool.rejected``），无论最终成功与否都带出来——成功时进
    ``summarize_outcome`` 的 ``rejected_reasons``（供教师看到"曾经淘汰过几道"），
    失败时在 ``_rules_or_reject`` 里当兜底传给 ``VariationRejectedError.extra["rejected"]``。
    """

    variations: tuple[ValidatedVariation, ...]
    reviews: tuple[ReviewRecord, ...]
    generator_name: str
    generator_profile_id: UUID
    reviewer_name: str | None
    reviewer_profile_id: UUID | None
    rejected: tuple[str, ...]


def _rules_or_reject[T](fn: Callable[[], T], *, rejected: tuple[str, ...] = ()) -> T:
    """把规则层的 ``VariationRuleError`` 翻译成类型化的 ``VariationRejectedError``（422）。

    ``err.rejected or rejected``：``select_candidate_pool`` 失败时错误自带淘汰原因
    （用它）；``apply_review`` 失败（如 ``review_below_threshold``）时错误本身不带
    ``rejected``，落回调用方传入的候选池阶段淘汰原因（``pool.rejected``）——两种情况下这都是
    **完整**列表（``too_few_candidates`` 的 ``err.rejected``、或候选池阶段的 ``pool.rejected``
    都没有被截断过）。HTTP 响应体的 ``extra["rejected"]`` 仍然只取前两条（§4.3 冻结的形状）；
    完整的计数与原因额外记在异常实例的 ``rejected_candidate_count``/``all_rejected_reasons``
    上（不进 ``extra``，见 ``VariationRejectedError`` docstring），供失败收尾把它们写进运行的
    ``result_json``（final-fix Task 5，A-Minor-2）。
    """
    try:
        return fn()
    except VariationRuleError as err:
        full = list(err.rejected or rejected)
        raise VariationRejectedError(
            err.message,
            rule=err.code,
            rejected=full[:2],
            rejected_candidate_count=len(full),
            all_rejected_reasons=tuple(full),
        ) from err


async def run_variation_workflow(
    *,
    model: ModelPort,
    source: PromptSource,
    params: VariationParams,
    rules: RuleContext,
    images: tuple[ModelImage, ...],
    generator: ResolvedModelProfile,
    reviewer: ResolvedModelProfile | None,
    document_id: UUID | None,
    on_stage: Callable[[VariationRunStatus], Awaitable[None]],
) -> VariationOutcome:
    """旧 ``runVariationWorkflow`` 的移植（§4.4 冻结接口）。命题 0.35/6000、审校 0/7000

    （全局约束）；两次调用的 ``images`` 原样传入、``meter.page_count`` 恒为 0（变式生成不是
    按页计费的识题调用，全局约束没有给它一个页数概念）。``quick`` 模式只跑命题 + 规则层，
    审校记录用 ``rules_passed_review()`` 补齐，不发起第二次模型调用。

    ``rules.allow_diagrams`` 在这里按 ``params.diagram_mode`` 强制覆盖成
    ``diagram_mode is AUTO``——旧 ``runVariationWorkflow`` 对两次解析调用都是当场用
    ``input.diagramMode === "auto"`` 现算 ``allowDiagrams``，从不接受调用方传别的值；
    调用方传进来的 ``rules`` 若带着不一致的 ``allow_diagrams``（比如 ``never`` 模式却给了
    ``True``/``None``），规则层会在 ``never`` 模式下放行本该被拒绝的题图，这里不信任调用方
    已经算对，在工作流入口重新派生一次，保证 ``never`` 恒拒题图、``auto`` 恒放行合法题图。
    """
    rules = replace(rules, allow_diagrams=params.diagram_mode is VariationDiagramMode.AUTO)

    await on_stage(VariationRunStatus.GENERATING)
    generation = await model.complete(
        ModelCallRequest(
            profile=generator,
            system=GENERATOR_SYSTEM,
            text=generation_prompt(
                source,
                count=params.count,
                difficulty=params.difficulty,
                focus=params.focus,
                instructions=params.instructions,
                allowed_tags=rules.allowed_tags,
                diagram_mode=params.diagram_mode.value,
            ),
            meter=UsageContext(
                purpose=UsagePurpose.VARIATION_GENERATION, document_id=document_id, page_count=0
            ),
            images=images,
            json_mode=True,
            temperature=0.35,
            max_output_tokens=6000,
        )
    )

    await on_stage(VariationRunStatus.VALIDATING)
    pool = _rules_or_reject(
        lambda: select_candidate_pool(generation.text, target_count=params.count, rules=rules)
    )

    if params.quality_mode is VariationQualityMode.QUICK:
        return VariationOutcome(
            variations=tuple(pool.variations),
            reviews=tuple(rules_passed_review() for _ in pool.variations),
            generator_name=generator.display_name,
            generator_profile_id=generator.profile_id,
            reviewer_name=None,
            reviewer_profile_id=None,
            rejected=pool.rejected,
        )

    await on_stage(VariationRunStatus.REVIEWING)
    checker = reviewer or generator
    review = await model.complete(
        ModelCallRequest(
            profile=checker,
            system=REVIEWER_SYSTEM,
            text=review_prompt(
                source,
                candidates=pool.variations,
                difficulty=params.difficulty,
                focus=params.focus,
                instructions=params.instructions,
                diagram_mode=params.diagram_mode.value,
            ),
            meter=UsageContext(
                purpose=UsagePurpose.VARIATION_REVIEW, document_id=document_id, page_count=0
            ),
            images=images,
            json_mode=True,
            temperature=0.0,
            max_output_tokens=7000,
        )
    )
    batch = _rules_or_reject(
        lambda: apply_review(
            review.text, candidates=pool.variations, rules=rules, reviewer=checker.display_name
        ),
        rejected=pool.rejected,
    )
    return VariationOutcome(
        variations=tuple(batch.variations),
        reviews=tuple(batch.reviews),
        generator_name=generator.display_name,
        generator_profile_id=generator.profile_id,
        reviewer_name=checker.display_name,
        reviewer_profile_id=checker.profile_id,
        rejected=pool.rejected,
    )


def summarize_outcome(outcome: VariationOutcome) -> dict[str, Any]:
    """压成 ``VariationRunOut.workflow``（§4.2）的 snake_case 键，供落库（旧

    ``app/api/questions/[questionId]/variations/route.ts`` 的 ``summary`` 对象只有
    ``generator``/``reviewer``/``rejectedCandidateCount``/``passed``/``revised``/
    ``rulesPassed``/``diagrams`` 七项；``generator_profile_id``/``reviewer_profile_id``/
    ``rejected_reasons`` 是新系统响应模型新增的三项，旧实现没有对应字段）。

    ``rejected_reasons`` 是完整列表（不截断）——截断到前两条只发生在
    ``VariationRejectedError.extra["rejected"]``（失败路径的错误响应），这里是成功路径
    展示给教师的完整记录。

    ``generator_profile_id``/``reviewer_profile_id`` 转成 ``str``（``None`` 时保持 ``None``）——
    这个字典要整个塞进 ``variation_runs.result_json``（``sa.JSON`` 列，序列化器是
    ``json.dumps(..., ensure_ascii=False, separators=...)``，没有 ``default=``），裸 ``UUID``
    会在落库那一步炸 ``TypeError``。领域层不认识 SQLAlchemy，但"这个字典最终要能被
    ``json.dumps`` 一次性序列化"是调用方（``jianti_adapters``）对这个纯函数唯一能提的形状
    要求，这里满足它不算破坏纯逻辑边界。
    """
    return {
        "generator": outcome.generator_name,
        "generator_profile_id": str(outcome.generator_profile_id),
        "reviewer": outcome.reviewer_name,
        "reviewer_profile_id": str(outcome.reviewer_profile_id) if outcome.reviewer_profile_id else None,
        "rejected_candidate_count": len(outcome.rejected),
        "rejected_reasons": list(outcome.rejected),
        "passed": sum(1 for review in outcome.reviews if review.status == "passed"),
        "revised": sum(1 for review in outcome.reviews if review.status == "revised"),
        "rules_passed": sum(1 for review in outcome.reviews if review.status == "rules_passed"),
        "diagrams": sum(1 for variation in outcome.variations if variation.diagram),
    }


__all__ = [
    "GENERATED_DOCUMENT_MIME",
    "STALE_RUN_AFTER",
    "VariationOutcome",
    "VariationParams",
    "ineligibility_reason",
    "run_variation_workflow",
    "summarize_outcome",
]
