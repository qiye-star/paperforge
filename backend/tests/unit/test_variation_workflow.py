"""``jianti_domains.bank.variations``：纯逻辑的双 Agent 工作流编排（docs/rebuild/11 §2.1/§4.4）。

用 ``jianti_adapters.models.fake.ScriptedModel`` 断网跑通两次 ``ModelPort.complete()`` 调用；
断言参数（temperature/max_output_tokens/json_mode/meter）与 ``on_stage`` 顺序，不断言提示词
具体文案（那是 ``test_variation_prompts.py`` 的职责）。
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from uuid import UUID, uuid4

import pytest
from pydantic import SecretStr

from jianti_adapters.models.fake import ScriptedModel
from jianti_core.errors import VariationRejectedError
from jianti_domains.bank.variation_prompts import PromptSource
from jianti_domains.bank.variation_rules import ReviewRecord, RuleContext, ValidatedVariation, VariationOption
from jianti_domains.bank.variations import (
    VariationOutcome,
    VariationParams,
    ineligibility_reason,
    run_variation_workflow,
    summarize_outcome,
)
from jianti_domains.enums import VariationDiagramMode, VariationQualityMode, VariationRunStatus
from jianti_domains.model_calls import (
    ModelImage,
    ModelPrices,
    ModelProfileScope,
    ModelProtocol,
    ResolvedModelProfile,
    TokenUsage,
    UsagePurpose,
)
from jianti_domains.ports import ModelCallResult

SOURCE_STEM = "若 x=1，则 x+1 等于多少？"
ALLOWED_TAGS = ("函数", "方程")
FALLBACK_TAGS = ("函数",)

_STEM_1 = "变式一"
_STEM_2 = "变式二"


def _profile(name: str = "测试模型", *, profile_id: UUID | None = None) -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=profile_id or uuid4(),
        display_name=name,
        protocol=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
        scope=ModelProfileScope.PLATFORM,
        base_url="https://example.invalid",
        model="m",
        api_key=SecretStr("sk-test"),
        timeout_seconds=30.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _source(**overrides: object) -> PromptSource:
    base: dict[str, object] = {
        "type": "single",
        "stem": SOURCE_STEM,
        "options": [{"key": "A", "content": "1"}, {"key": "B", "content": "2"}],
        "answer": "B",
        "analysis": "代入。",
        "tags": ["函数"],
        "has_images": False,
        "material": "",
    }
    base.update(overrides)
    return PromptSource(**base)  # type: ignore[arg-type]


def _rules(**overrides: object) -> RuleContext:
    base: dict[str, object] = {
        "source_type": "single",
        "source_stem": SOURCE_STEM,
        "allowed_tags": ALLOWED_TAGS,
        "fallback_tags": FALLBACK_TAGS,
        "allow_diagrams": True,
    }
    base.update(overrides)
    return RuleContext(**base)  # type: ignore[arg-type]


def _params(**overrides: object) -> VariationParams:
    base: dict[str, object] = {
        "count": 1,
        "difficulty": "similar",
        "focus": "",
        "instructions": "",
        "quality_mode": VariationQualityMode.REVIEWED,
        "diagram_mode": VariationDiagramMode.AUTO,
    }
    base.update(overrides)
    return VariationParams(**base)  # type: ignore[arg-type]


def _variation_payload(
    stem: str, *, type_: str = "single", diagram: dict[str, object] | None = None
) -> dict[str, object]:
    payload: dict[str, object] = {
        "stem": stem,
        "type": type_,
        "options": [{"key": "A", "content": "2"}, {"key": "B", "content": "3"}],
        "answer": "B",
        "analysis": "代入计算。",
        "tags": ["函数"],
        "changeNote": "改变数值",
    }
    if diagram is not None:
        payload["diagram"] = diagram
    return payload


def _valid_diagram() -> dict[str, object]:
    return {
        "version": 1,
        "kind": "geometry",
        "altText": "示意图",
        "elements": [{"type": "point", "at": [100, 100], "label": "A"}],
    }


def _generation_result(variations: list[dict[str, object]]) -> ModelCallResult:
    return ModelCallResult(
        text=json.dumps({"variations": variations}, ensure_ascii=False),
        usage=TokenUsage(),
        profile_id=uuid4(),
        model="m",
    )


def _review_result(reviews: list[dict[str, object]]) -> ModelCallResult:
    return ModelCallResult(
        text=json.dumps({"reviews": reviews}, ensure_ascii=False),
        usage=TokenUsage(),
        profile_id=uuid4(),
        model="m",
    )


def _two_candidate_generation() -> ModelCallResult:
    """命题 Agent 一次返回 ``count + 1 = 2`` 道候选（``params.count`` 恒为 1）。"""
    return _generation_result([_variation_payload(_STEM_1), _variation_payload(_STEM_2)])


def _single_pass_review(score: int) -> ModelCallResult:
    """审校 Agent 对池内唯一候选（``_STEM_1``）给出 ``pass``、指定分数。"""
    return _review_result(
        [
            {
                "index": 1,
                "verdict": "pass",
                "score": score,
                "issues": [],
                "finalVariation": _variation_payload(_STEM_1),
            }
        ]
    )


def _stage_recorder() -> tuple[list[VariationRunStatus], Callable[[VariationRunStatus], Awaitable[None]]]:
    stages: list[VariationRunStatus] = []

    async def on_stage(stage: VariationRunStatus) -> None:
        stages.append(stage)

    return stages, on_stage


# ── ① reviewed：两次调用的参数 ──────────────────────────────────────────


async def test_reviewed_workflow_calls_model_twice_with_expected_parameters() -> None:
    generator = _profile("命题模型")
    images = (ModelImage(label="题目图 1", media_type="image/png", data_base64="QQ=="),)
    model = ScriptedModel(results=[_two_candidate_generation(), _single_pass_review(90)])
    stages, on_stage = _stage_recorder()
    document_id = uuid4()

    outcome = await run_variation_workflow(
        model=model,
        source=_source(),
        params=_params(),
        rules=_rules(),
        images=images,
        generator=generator,
        reviewer=None,
        document_id=document_id,
        on_stage=on_stage,
    )

    assert stages == [
        VariationRunStatus.GENERATING,
        VariationRunStatus.VALIDATING,
        VariationRunStatus.REVIEWING,
    ]
    assert len(model.calls) == 2
    first, second = model.calls

    assert first.temperature == 0.35
    assert first.max_output_tokens == 6000
    assert first.json_mode is True
    assert first.meter.purpose is UsagePurpose.VARIATION_GENERATION
    assert first.meter.page_count == 0
    assert first.images == images

    assert second.temperature == 0.0
    assert second.max_output_tokens == 7000
    assert second.json_mode is True
    assert second.meter.purpose is UsagePurpose.VARIATION_REVIEW
    assert second.meter.page_count == 0
    assert second.images == images

    assert len(outcome.variations) == 1
    assert outcome.reviews[0].status == "passed"


# ── ② 审校模型选择 ──────────────────────────────────────────────────────


async def test_review_call_uses_generator_profile_when_reviewer_not_given() -> None:
    generator = _profile("命题模型")
    model = ScriptedModel(results=[_two_candidate_generation(), _single_pass_review(90)])
    _, on_stage = _stage_recorder()

    await run_variation_workflow(
        model=model,
        source=_source(),
        params=_params(),
        rules=_rules(),
        images=(),
        generator=generator,
        reviewer=None,
        document_id=None,
        on_stage=on_stage,
    )

    assert model.calls[1].profile.profile_id == generator.profile_id


async def test_review_call_uses_reviewer_profile_when_given() -> None:
    generator = _profile("命题模型")
    reviewer = _profile("审校模型")
    model = ScriptedModel(results=[_two_candidate_generation(), _single_pass_review(90)])
    _, on_stage = _stage_recorder()

    await run_variation_workflow(
        model=model,
        source=_source(),
        params=_params(),
        rules=_rules(),
        images=(),
        generator=generator,
        reviewer=reviewer,
        document_id=None,
        on_stage=on_stage,
    )

    assert model.calls[1].profile.profile_id == reviewer.profile_id


# ── ③ quick 模式 ────────────────────────────────────────────────────────


async def test_quick_mode_calls_model_once_and_skips_review_stage() -> None:
    generator = _profile("命题模型")
    model = ScriptedModel(results=[_two_candidate_generation()])
    stages, on_stage = _stage_recorder()

    outcome = await run_variation_workflow(
        model=model,
        source=_source(),
        params=_params(quality_mode=VariationQualityMode.QUICK),
        rules=_rules(),
        images=(),
        generator=generator,
        reviewer=None,
        document_id=None,
        on_stage=on_stage,
    )

    assert len(model.calls) == 1
    assert VariationRunStatus.REVIEWING not in stages
    assert stages == [VariationRunStatus.GENERATING, VariationRunStatus.VALIDATING]
    assert len(outcome.reviews) == len(outcome.variations)
    assert all(review.status == "rules_passed" for review in outcome.reviews)
    assert outcome.reviewer_name is None
    assert outcome.reviewer_profile_id is None


# ── ④ 审校分数不达标 ────────────────────────────────────────────────────


async def test_review_below_threshold_raises_variation_rejected() -> None:
    generator = _profile("命题模型")
    model = ScriptedModel(results=[_two_candidate_generation(), _single_pass_review(74)])
    _, on_stage = _stage_recorder()

    with pytest.raises(VariationRejectedError) as exc_info:
        await run_variation_workflow(
            model=model,
            source=_source(),
            params=_params(),
            rules=_rules(),
            images=(),
            generator=generator,
            reviewer=None,
            document_id=None,
            on_stage=on_stage,
        )

    assert exc_info.value.extra["rule"] == "review_below_threshold"


# ── ⑤ 候选池存活不足 ────────────────────────────────────────────────────


async def test_insufficient_candidate_pool_raises_with_first_two_rejected_reasons() -> None:
    generator = _profile("命题模型")
    # 三道全部题型与原题（single）不一致 → 全部在规则层被淘汰，池内存活 0 < target_count=2。
    model = ScriptedModel(
        results=[
            _generation_result(
                [
                    _variation_payload("候选一", type_="fill"),
                    _variation_payload("候选二", type_="fill"),
                    _variation_payload("候选三", type_="fill"),
                ]
            )
        ]
    )
    _, on_stage = _stage_recorder()

    with pytest.raises(VariationRejectedError) as exc_info:
        await run_variation_workflow(
            model=model,
            source=_source(),
            params=_params(count=2),
            rules=_rules(),
            images=(),
            generator=generator,
            reviewer=None,
            document_id=None,
            on_stage=on_stage,
        )

    rejected = exc_info.value.extra["rejected"]
    assert isinstance(rejected, list)
    assert len(rejected) == 2
    assert all("候选" in reason for reason in rejected)


# ── 题图模式：allow_diagrams 由 params.diagram_mode 派生，不信任调用方传入的 rules ──────


async def test_never_mode_rejects_diagram_even_when_rule_context_allows_it() -> None:
    """旧 ``runVariationWorkflow`` 对两次解析调用都是当场用 ``diagramMode === "auto"``

    现算 ``allowDiagrams``。调用方（``rules`` 夹具）这里故意传 ``allow_diagrams=True``，
    模拟"没算对"或"复用了别处的 RuleContext"——``never`` 模式必须仍然拒绝题图，不能信任
    调用方传入的 ``rules.allow_diagrams``。
    """
    generator = _profile("命题模型")
    model = ScriptedModel(
        results=[
            _generation_result(
                [
                    _variation_payload(_STEM_1, diagram=_valid_diagram()),
                    _variation_payload(_STEM_2),
                ]
            )
        ]
    )
    _, on_stage = _stage_recorder()

    outcome = await run_variation_workflow(
        model=model,
        source=_source(),
        params=_params(quality_mode=VariationQualityMode.QUICK, diagram_mode=VariationDiagramMode.NEVER),
        rules=_rules(allow_diagrams=True),
        images=(),
        generator=generator,
        reviewer=None,
        document_id=None,
        on_stage=on_stage,
    )

    assert len(outcome.variations) == 1
    assert outcome.variations[0].stem == _STEM_2
    assert outcome.variations[0].diagram is None
    assert any("diagram" in reason or "题图" in reason for reason in outcome.rejected)


async def test_auto_mode_still_accepts_valid_diagram() -> None:
    generator = _profile("命题模型")
    model = ScriptedModel(
        results=[
            _generation_result(
                [
                    _variation_payload(_STEM_1, diagram=_valid_diagram()),
                    _variation_payload(_STEM_2),
                ]
            )
        ]
    )
    _, on_stage = _stage_recorder()

    outcome = await run_variation_workflow(
        model=model,
        source=_source(),
        params=_params(quality_mode=VariationQualityMode.QUICK, diagram_mode=VariationDiagramMode.AUTO),
        rules=_rules(allow_diagrams=False),
        images=(),
        generator=generator,
        reviewer=None,
        document_id=None,
        on_stage=on_stage,
    )

    assert len(outcome.variations) == 1
    assert outcome.variations[0].stem == _STEM_1
    assert outcome.variations[0].diagram == _valid_diagram()


# ── ⑥ summarize_outcome 的键 ─────────────────────────────────────────────


def test_summarize_outcome_keys_match_workflow_shape() -> None:
    variation = ValidatedVariation(
        type="single",
        stem="变式",
        options=(VariationOption(key="A", content="2"), VariationOption(key="B", content="3")),
        answer="B",
        analysis="代入。",
        tags=("函数",),
        change_note="改变数值",
        diagram={"version": 1, "kind": "geometry", "altText": "示意图", "elements": []},
    )
    review = ReviewRecord(mode="multi_agent", status="passed", score=90, issues=(), reviewer="审校模型")
    outcome = VariationOutcome(
        variations=(variation,),
        reviews=(review,),
        generator_name="命题模型",
        generator_profile_id=uuid4(),
        reviewer_name="审校模型",
        reviewer_profile_id=uuid4(),
        rejected=("候选 2：题型不一致",),
    )

    summary = summarize_outcome(outcome)

    assert set(summary.keys()) == {
        "generator",
        "generator_profile_id",
        "reviewer",
        "reviewer_profile_id",
        "rejected_candidate_count",
        "rejected_reasons",
        "passed",
        "revised",
        "rules_passed",
        "diagrams",
    }
    assert summary["generator"] == "命题模型"
    assert summary["reviewer"] == "审校模型"
    assert summary["rejected_candidate_count"] == 1
    assert summary["rejected_reasons"] == ["候选 2：题型不一致"]
    assert summary["passed"] == 1
    assert summary["revised"] == 0
    assert summary["rules_passed"] == 0
    assert summary["diagrams"] == 1


def test_summarize_outcome_round_trips_through_json_dumps() -> None:
    """``variation_runs.result_json`` 是 ``sa.JSON`` 列，序列化器不带 ``default=``——裸

    ``UUID`` 会让 ``json.dumps`` 炸 ``TypeError``。这里直接复刻那个序列化器的调用方式
    （紧凑分隔、中文不转义，R3 的既定约定），确认 ``summarize_outcome`` 的产出能整个塞进去，
    且 ``generator_profile_id``/``reviewer_profile_id`` 落地后仍是可读的字符串。
    """
    variation = ValidatedVariation(
        type="single",
        stem="变式",
        options=(),
        answer="B",
        analysis="代入。",
        tags=("函数",),
        change_note="改变数值",
        diagram=None,
    )
    generator_id = uuid4()
    outcome = VariationOutcome(
        variations=(variation,),
        reviews=(ReviewRecord(mode="rules", status="rules_passed", score=None, issues=(), reviewer=None),),
        generator_name="命题模型",
        generator_profile_id=generator_id,
        reviewer_name=None,
        reviewer_profile_id=None,
        rejected=(),
    )

    summary = summarize_outcome(outcome)
    dumped = json.dumps(summary, ensure_ascii=False, separators=(",", ":"))
    reloaded = json.loads(dumped)

    assert reloaded["generator_profile_id"] == str(generator_id)
    assert reloaded["reviewer_profile_id"] is None


# ── ⑦ ineligibility_reason ──────────────────────────────────────────────


def _reason(
    *, in_bank: bool, needs_human_review: bool | None, is_variation: bool, answer_status: str = "present"
) -> str | None:
    return ineligibility_reason(
        in_bank=in_bank,
        needs_human_review=needs_human_review,
        is_variation=is_variation,
        answer_status=answer_status,
    )


def test_ineligibility_reason_not_approved_when_not_in_bank() -> None:
    assert _reason(in_bank=False, needs_human_review=False, is_variation=False) == "not_approved"


def test_ineligibility_reason_needs_review_when_true_or_none() -> None:
    assert _reason(in_bank=True, needs_human_review=True, is_variation=False) == "needs_review"
    assert _reason(in_bank=True, needs_human_review=None, is_variation=False) == "needs_review"


def test_ineligibility_reason_is_variation() -> None:
    assert _reason(in_bank=True, needs_human_review=False, is_variation=True) == "is_variation"


def test_ineligibility_reason_answer_missing() -> None:
    reason = _reason(in_bank=True, needs_human_review=False, is_variation=False, answer_status="missing")
    assert reason == "answer_missing"


def test_ineligibility_reason_none_when_all_pass() -> None:
    assert _reason(in_bank=True, needs_human_review=False, is_variation=False) is None


def test_ineligibility_reason_checks_in_order() -> None:
    # 未入库同时也待复核/是变式/缺答案 —— 仍取 not_approved（顺序判定，第一条命中即返回）。
    not_approved = _reason(in_bank=False, needs_human_review=True, is_variation=True, answer_status="missing")
    assert not_approved == "not_approved"
    # 已入库但待复核，即使同时是变式/缺答案 —— 仍取 needs_review。
    needs_review = _reason(in_bank=True, needs_human_review=True, is_variation=True, answer_status="missing")
    assert needs_review == "needs_review"
