"""``jianti_domains.bank.variation_rules``：规格 §2.2 逐条移植（docs/rebuild/11）。

逐行照搬旧 ``lib/question-variations.ts``（`parseVariationModelContent` → ``validate_variations``、
`parseVariationCandidatePool` → ``select_candidate_pool``、`parseVariationReviewContent` →
``apply_review``）。夹具照抄旧 ``tests/question-bank-sharing.test.mjs:97-200`` 的
``validVariations``（两道单选）与 sourceStem/allowedTags/fallbackTags。

按 ``tests/CLAUDE.md``：断言错误码，不断言中文；只在少数用例里断言消息中的定位序号（如「第 2 道」），
钉住定位信息不回归，而不是钉中文文案本身。
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from jianti_domains.bank.variation_rules import (
    LIMITS,
    MAX_ISSUES,
    MAX_OPTIONS,
    ReviewRecord,
    RuleContext,
    ValidatedVariation,
    VariationRuleError,
    apply_review,
    parse_stored_review,
    rules_passed_review,
    select_candidate_pool,
    validate_variations,
)

SOURCE_STEM = "若 x=1，则 x+1 等于多少？"
ALLOWED_TAGS = ("函数", "方程")
FALLBACK_TAGS = ("函数",)

# 旧 tests/question-bank-sharing.test.mjs:97-113 的 validVariations（两道单选）。
VALID_VARIATIONS: list[dict[str, Any]] = [
    {
        "stem": "若 x=2，则 x+1 等于多少？",
        "type": "single",
        "options": [{"key": "A", "content": "2"}, {"key": "B", "content": "3"}],
        "answer": "B",
        "analysis": "代入。",
        "tags": ["函数"],
        "changeNote": "改变数值",
    },
    {
        "stem": "若 x=3，则 2x 等于多少？",
        "type": "single",
        "options": [{"key": "A", "content": "5"}, {"key": "B", "content": "6"}],
        "answer": "B",
        "analysis": "计算。",
        "tags": ["函数"],
        "changeNote": "改变运算",
    },
]


def _rules(**overrides: object) -> RuleContext:
    base: dict[str, object] = {
        "source_type": "single",
        "source_stem": SOURCE_STEM,
        "allowed_tags": ALLOWED_TAGS,
        "fallback_tags": FALLBACK_TAGS,
        "allow_diagrams": None,
    }
    base.update(overrides)
    return RuleContext(**base)  # type: ignore[arg-type]


def _variation(**overrides: object) -> dict[str, Any]:
    import copy

    base = copy.deepcopy(VALID_VARIATIONS[0])
    base.update(overrides)
    return base


def _validate(
    raw: list[dict[str, Any]], count: int | None = None, **rule_overrides: object
) -> list[ValidatedVariation]:
    resolved_count = count if count is not None else len(raw)
    return validate_variations(raw, count=resolved_count, rules=_rules(**rule_overrides))


# ---------------------------------------------------------------------------
# 题型必须相同
# ---------------------------------------------------------------------------


def test_type_mismatch_rejected() -> None:
    raw = [_variation(type="multiple"), VALID_VARIATIONS[1]]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw)
    assert excinfo.value.code == "type_mismatch"
    assert "第 1 道" in excinfo.value.message


def test_type_missing_falls_back_to_source_type_and_passes() -> None:
    variation = _variation()
    del variation["type"]
    result = _validate([variation, VALID_VARIATIONS[1]])
    assert result[0].type == "single"


def test_type_mismatch_message_pins_second_item_ordinal() -> None:  # 钉住定位信息，不是中文文案
    raw = [VALID_VARIATIONS[0], _variation(type="multiple", stem="若 x=9，则 x+1 等于多少？")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw)
    assert excinfo.value.code == "type_mismatch"
    assert "第 2 道" in excinfo.value.message


# ---------------------------------------------------------------------------
# 选项数 <= 8 / 选择题 >= 2 / 非选择题零选项
# ---------------------------------------------------------------------------


def test_too_many_options_rejected() -> None:
    options = [{"key": str(i), "content": f"选项{i}"} for i in range(MAX_OPTIONS + 1)]
    raw = [_variation(options=options)]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "too_many_options"


def test_choice_needs_at_least_two_options() -> None:
    raw = [_variation(options=[{"key": "A", "content": "2"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "choice_needs_options"


def test_non_choice_type_rejects_any_options() -> None:
    raw = [_variation(type="fill", stem="原填空题变式一", options=[{"key": "A", "content": "2"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1, source_type="fill", source_stem="原填空题")
    assert excinfo.value.code == "non_choice_has_options"


# ---------------------------------------------------------------------------
# 选项键 / 内容重复
# ---------------------------------------------------------------------------


def test_duplicate_option_key_case_insensitive() -> None:
    raw = [_variation(options=[{"key": "A", "content": "2"}, {"key": "a", "content": "3"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "duplicate_option_key"


def test_duplicate_option_content_after_nfkc() -> None:  # 「２」与「2」NFKC 归一化后相同
    raw = [_variation(options=[{"key": "A", "content": "２"}, {"key": "B", "content": "2"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "duplicate_option_content"


# ---------------------------------------------------------------------------
# 题干查重
# ---------------------------------------------------------------------------


def test_duplicate_stem_against_source_question() -> None:  # 只差标点/全角，比较态相同
    raw = [_variation(stem="若x=1,则x+1等于多少?")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "duplicate_stem"


def test_duplicate_stem_within_same_batch() -> None:
    raw = [VALID_VARIATIONS[0], VALID_VARIATIONS[0]]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw)
    assert excinfo.value.code == "duplicate_stem"


# ---------------------------------------------------------------------------
# 标签
# ---------------------------------------------------------------------------


def test_tags_filtered_deduplicated_and_capped_at_three() -> None:
    raw = [_variation(tags=["函数", "函数", "方程", "不存在的标签", "函数", "方程"])]
    # 允许目录里只有两个标签，去重后最多两个 —— 换一批更宽的允许目录来验证「截 3 个」。
    result = _validate(
        raw,
        count=1,
        allowed_tags=("函数", "方程", "几何", "代数"),
    )
    raw2 = [_variation(tags=["函数", "方程", "几何", "代数", "函数"])]
    result2 = _validate(raw2, count=1, allowed_tags=("函数", "方程", "几何", "代数"))
    assert result[0].tags == ("函数", "方程")
    assert result2[0].tags == ("函数", "方程", "几何")  # 去重后截前 3 个


def test_tags_missing_falls_back_to_filtered_source_tags() -> None:
    variation = _variation()
    del variation["tags"]
    result = _validate([variation], count=1, fallback_tags=("函数", "不在允许目录里"))
    assert result[0].tags == ("函数",)  # 回落标签也要先按允许目录过滤


def test_tags_all_filtered_out_falls_back() -> None:
    raw = [_variation(tags=["不存在1", "不存在2"])]
    result = _validate(raw, count=1, fallback_tags=("函数",))
    assert result[0].tags == ("函数",)


# ---------------------------------------------------------------------------
# 长度上限（js_length，按 UTF-16 码元）
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "field,limit",
    [
        ("stem", LIMITS["stem"]),
        ("answer", LIMITS["answer"]),
        ("analysis", LIMITS["analysis"]),
        ("changeNote", LIMITS["change_note"]),
    ],
)
def test_top_level_field_over_limit_rejected(field: str, limit: int) -> None:
    raw = [_variation(**{field: "a" * (limit + 1)})]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "field_invalid"


def test_option_content_over_limit_rejected() -> None:
    long_content = "a" * (LIMITS["option_content"] + 1)
    raw = [_variation(options=[{"key": "A", "content": long_content}, {"key": "B", "content": "b"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "field_invalid"


def test_option_key_over_limit_rejected() -> None:
    long_key = "A" * (LIMITS["option_key"] + 1)
    raw = [_variation(options=[{"key": long_key, "content": "a"}, {"key": "B", "content": "b"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "field_invalid"


def test_stem_length_counts_emoji_as_two_utf16_units() -> None:
    # 每个 emoji 按 UTF-16 代理对算 2 个码元：limit // 2 + 1 个 emoji 就会超限。
    limit = LIMITS["stem"]
    emoji_count = limit // 2 + 1
    raw = [_variation(stem="\U0001f600" * emoji_count)]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "field_invalid"


def test_null_byte_in_stem_rejected() -> None:
    raw = [_variation(stem="若 x=1\u0000，变式")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "field_invalid"


def test_lone_surrogate_in_stem_rejected() -> None:
    # 控制器裁定：js_length 用 surrogatepass 放行孤立代理项参与计数，但它们不是合法字符——
    # UTF-8 无法编码孤立代理项，放过关会在落库时才崩溃，bounded_text 要像空字节一样拒绝它。
    raw = [_variation(stem="若 x=1\ud800，变式")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "field_invalid"


# ---------------------------------------------------------------------------
# LaTeX 配平
# ---------------------------------------------------------------------------


def test_unbalanced_math_in_analysis_rejected() -> None:
    raw = [_variation(analysis="代入 $x=2 后计算")]  # 缺右边的 $
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "unbalanced_math"


def test_escaped_dollar_not_counted_towards_balance() -> None:
    raw = [_variation(analysis="单价 \\$5 元，不是数学公式")]
    result = _validate(raw, count=1)
    assert result[0].analysis == "单价 \\$5 元，不是数学公式"


def test_unbalanced_math_checked_in_each_option() -> None:
    raw = [_variation(options=[{"key": "A", "content": "$x"}, {"key": "B", "content": "y"}])]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1)
    assert excinfo.value.code == "unbalanced_math"


# ---------------------------------------------------------------------------
# 图形一致性
# ---------------------------------------------------------------------------


def test_diagram_forbidden_in_never_mode() -> None:
    elements = [{"type": "point", "at": [10, 10], "label": ""}]
    diagram = {"version": 1, "kind": "geometry", "altText": "示意图", "elements": elements}
    raw = [_variation(diagram=diagram)]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1, allow_diagrams=False)
    assert excinfo.value.code == "diagram_forbidden"


def test_diagram_missing_when_stem_references_ru_tu_without_diagram() -> None:
    raw = [_variation(stem="如图，求阴影部分面积")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1, allow_diagrams=True)
    assert excinfo.value.code == "diagram_missing"


def test_diagram_missing_when_stem_references_gen_ju_xia_tu() -> None:
    raw = [_variation(stem="根据下图，求阴影部分面积")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1, allow_diagrams=True)
    assert excinfo.value.code == "diagram_missing"


def test_diagram_missing_when_allow_diagrams_is_none_and_stem_references_tu() -> None:
    """final-fix Task 6（A-Minor-4）：``allow_diagrams=None``（未指定，只有采用时复验——

    ``accept_variation_candidates`` 传的正是 ``None``——才会用到）按 ``auto`` 处理，**包括**
    这条 ``diagram_missing`` 检查：``validate_variations`` 第 268 行只在 ``allow_diagrams is
    False`` 时才跳过 ``parse_question_diagram``，``None`` 和 ``True`` 走的是同一条分支。此前
    ``RuleContext.allow_diagrams`` 的字段注释写的是「按 auto 处理但不强制要求出图」，与代码
    实际行为不符（正确说法：``None`` 与 ``True`` 在这条规则上完全等价），且没有测试钉住。
    """
    raw = [_variation(stem="如图，求阴影部分面积")]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1, allow_diagrams=None)
    assert excinfo.value.code == "diagram_missing"


def test_diagram_invalid_rejected() -> None:
    raw = [_variation(diagram={"version": 2, "kind": "geometry", "altText": "x", "elements": []})]
    with pytest.raises(VariationRuleError) as excinfo:
        _validate(raw, count=1, allow_diagrams=True)
    assert excinfo.value.code == "diagram_invalid"


# ---------------------------------------------------------------------------
# 其他：结构 / JSON 围栏
# ---------------------------------------------------------------------------


def test_too_few_variations_rejected() -> None:
    with pytest.raises(VariationRuleError) as excinfo:
        validate_variations([VALID_VARIATIONS[0]], count=2, rules=_rules())
    assert excinfo.value.code == "too_few_variations"


def test_invalid_json_content_rejected_by_pool() -> None:
    with pytest.raises(VariationRuleError) as excinfo:
        select_candidate_pool("不是 JSON", target_count=1, rules=_rules())
    assert excinfo.value.code == "invalid_json"


def test_json_code_fence_stripped_and_parsed_by_pool() -> None:
    content = "```json\n" + json.dumps({"variations": VALID_VARIATIONS}, ensure_ascii=False) + "\n```"
    pool = select_candidate_pool(content, target_count=2, rules=_rules())
    assert len(pool.variations) == 2


def test_invalid_json_for_oversized_integer_literal() -> None:
    # json.loads 对数字字面量做 int() 转换；超过 4300 位（Python 整数-字符串转换的位数上限）时
    # 抛纯 ValueError，不是 json.JSONDecodeError 的子类——旧 JS `catch {}` 把它当无效 JSON 处理，
    # 这里也必须收成同一个 invalid_json，不能让它冒成未分类异常（会在 API 层变成 500）。
    content = '{"variations": [' + "9" * 4301 + "]}"
    with pytest.raises(VariationRuleError) as excinfo:
        select_candidate_pool(content, target_count=1, rules=_rules())
    assert excinfo.value.code == "invalid_json"


def test_invalid_json_for_deeply_nested_content() -> None:
    # 深度嵌套的数组/对象会让 json.loads 的（可能是纯 Python）解码器递归耗尽 Python 调用栈，
    # 抛 RecursionError——同样不是 JSONDecodeError 子类，必须收成 invalid_json。
    depth = 100_000
    content = "[" * depth + "]" * depth
    with pytest.raises(VariationRuleError) as excinfo:
        select_candidate_pool(content, target_count=1, rules=_rules())
    assert excinfo.value.code == "invalid_json"


# ---------------------------------------------------------------------------
# 候选池：跳过坏候选、从冗余候选补足数量；候选不足时带前两条淘汰原因
# ---------------------------------------------------------------------------


def test_pool_skips_bad_candidate_and_fills_from_extra_candidate() -> None:
    # 与旧测试原样：1 个坏候选（选项内容重复）+ 2 个好候选 + 1 个补位候选，要 2 个。
    invalid = _variation(options=[{"key": "A", "content": "2"}, {"key": "B", "content": "2"}])
    third = {
        "stem": "若 x=4，则 x-1 等于多少？",
        "type": "single",
        "options": [{"key": "A", "content": "2"}, {"key": "B", "content": "3"}],
        "answer": "B",
        "analysis": "代入计算。",
        "tags": ["函数"],
        "changeNote": "改变数值和运算",
    }
    content = json.dumps({"variations": [invalid, *VALID_VARIATIONS, third]}, ensure_ascii=False)
    pool = select_candidate_pool(content, target_count=2, rules=_rules())
    assert len(pool.variations) == 2
    assert len(pool.rejected) == 1
    assert "重复选项内容" in pool.rejected[0]


def test_pool_too_few_candidates_message_includes_first_two_reasons() -> None:
    bad_one = _variation(options=[{"key": "A", "content": "2"}, {"key": "B", "content": "2"}])
    bad_two = _variation(stem="")  # 空题干 -> field_invalid
    content = json.dumps({"variations": [bad_one, bad_two, VALID_VARIATIONS[1]]}, ensure_ascii=False)
    with pytest.raises(VariationRuleError) as excinfo:
        select_candidate_pool(content, target_count=2, rules=_rules())
    assert excinfo.value.code == "too_few_candidates"
    assert len(excinfo.value.rejected) == 2
    assert "候选 1" in excinfo.value.message
    assert "候选 2" in excinfo.value.message


def test_pool_rejects_duplicate_stem_within_pool() -> None:
    variations = [VALID_VARIATIONS[0], VALID_VARIATIONS[0], VALID_VARIATIONS[1]]
    content = json.dumps({"variations": variations}, ensure_ascii=False)
    pool = select_candidate_pool(content, target_count=2, rules=_rules())
    assert len(pool.variations) == 2
    assert any("重复" in reason for reason in pool.rejected)


# ---------------------------------------------------------------------------
# 独立审校：分数、问题列表、索引、条数、不能夹带私货
# ---------------------------------------------------------------------------


def _review_content(reviews: list[dict[str, Any]]) -> str:
    return json.dumps({"reviews": reviews}, ensure_ascii=False)


def _entry(
    index: int,
    final: dict[str, Any],
    *,
    verdict: str = "pass",
    score: object = 90,
    issues: object = None,
) -> dict[str, Any]:
    return {
        "index": index,
        "verdict": verdict,
        "score": score,
        "issues": issues if issues is not None else [],
        "finalVariation": final,
    }


def test_review_passed_and_revised_status_recorded_with_reviewer() -> None:
    candidates = _validate(VALID_VARIATIONS)
    revised_second = {
        **candidates[1].to_content_json(),
        "stem": "若 x=3，则 3x 等于多少？",
        "options": [{"key": "A", "content": "6"}, {"key": "B", "content": "9"}],
        "answer": "B",
        "analysis": "3×3=9。",
    }
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), score=92),
            _entry(2, revised_second, verdict="revise", score=88, issues=["原选项区分度不足"]),
        ]
    )
    result = apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert [review.status for review in result.reviews] == ["passed", "revised"]
    assert result.reviews[1].reviewer == "审校模型"
    assert result.variations[1].answer == "B"


def test_review_verdict_pass_but_modified_content_reports_revised() -> None:
    # 「改没改」不能只看 verdict：审校模型说 pass 但偷偷改了内容，仍要落成 revised——
    # 这条能把 `changed` 硬编码成 False 的实现挡下来（该实现下本用例会得到 "passed"，测试失败）。
    candidates = _validate(VALID_VARIATIONS)
    modified_first = {**candidates[0].to_content_json(), "analysis": "代入计算，已复核无误。"}
    content = _review_content(
        [
            _entry(1, modified_first),  # verdict 默认 "pass"
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    result = apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert result.reviews[0].status == "revised"
    assert result.reviews[1].status == "passed"


def test_review_whitespace_only_change_still_reports_passed() -> None:
    # 只有首尾空白差异：bounded_text 会 strip 掉，最终 ValidatedVariation 与候选逐字段相等，
    # changed 应为 False——与「改没改」用结构化相等而非字符串/序列化比较的设计一致。
    candidates = _validate(VALID_VARIATIONS)
    padded_first = {**candidates[0].to_content_json(), "analysis": f"  {candidates[0].analysis}\n"}
    content = _review_content(
        [
            _entry(1, padded_first),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    result = apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert result.reviews[0].status == "passed"


def test_review_below_threshold_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), score=74),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_below_threshold"


@pytest.mark.parametrize("bad_score", [101, "abc", 90.5])
def test_review_score_invalid_rejected(bad_score: object) -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), score=bad_score),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_score_invalid"


def test_review_score_90_point_0_treated_as_90_and_passes() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), score=90.0),
            _entry(2, candidates[1].to_content_json(), score=90.0),
        ]
    )
    result = apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert result.reviews[0].score == 90


def test_review_score_as_numeric_string_accepted() -> None:
    # 旧 JS `Number(item.score)` 对数字字符串一样生效：`"90"` 等价于 `90`，不能拒绝。
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), score="90"),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    result = apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert result.reviews[0].score == 90


def test_review_issues_too_many_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), issues=["问题"] * (MAX_ISSUES + 1)),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_issues_invalid"


def test_review_issues_non_array_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), issues="不是数组"),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_issues_invalid"


def test_review_single_issue_over_limit_is_field_invalid() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json(), issues=["a" * (LIMITS["issue"] + 1)]),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "field_invalid"


def test_review_duplicate_index_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json()),
            _entry(1, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_index_invalid"


def test_review_index_zero_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(0, candidates[0].to_content_json()),
            _entry(2, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_index_invalid"


def test_review_index_out_of_range_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json()),
            _entry(3, candidates[1].to_content_json()),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_index_invalid"


def test_review_index_as_numeric_string_accepted() -> None:
    # 旧 JS `Number(item.index)` 对数字字符串一样生效：`"1"` 等价于 `1`，不能拒绝。
    candidates = _validate(VALID_VARIATIONS)
    first_final = candidates[0].to_content_json()
    entries: list[dict[str, Any]] = [
        {"index": "1", "verdict": "pass", "score": 90, "issues": [], "finalVariation": first_final},
        _entry(2, candidates[1].to_content_json()),
    ]
    content = _review_content(entries)
    result = apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert result.variations[0].answer == candidates[0].answer


def test_review_count_mismatch_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    content = _review_content([_entry(1, candidates[0].to_content_json())])
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "review_count_mismatch"


def test_review_cannot_smuggle_type_change_whole_batch_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    tampered = {**candidates[1].to_content_json(), "type": "multiple"}
    content = _review_content(
        [
            _entry(1, candidates[0].to_content_json()),
            _entry(2, tampered),
        ]
    )
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review(content, candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "type_mismatch"


def test_apply_review_invalid_json_rejected() -> None:
    candidates = _validate(VALID_VARIATIONS)
    with pytest.raises(VariationRuleError) as excinfo:
        apply_review("不是 JSON", candidates=candidates, rules=_rules(), reviewer="审校模型")
    assert excinfo.value.code == "invalid_json"


# ---------------------------------------------------------------------------
# quick 模式与已存储审校记录
# ---------------------------------------------------------------------------


def test_rules_passed_review_score_is_none() -> None:
    review = rules_passed_review()
    assert isinstance(review, ReviewRecord)
    assert review.mode == "rules"
    assert review.status == "rules_passed"
    assert review.score is None


_VALID_STORED_REVIEW: dict[str, Any] = {
    "mode": "multi_agent",
    "status": "passed",
    "score": 91,
    "issues": [],
    "reviewer": "审校模型",
}


def test_parse_stored_review_rejects_out_of_range_score() -> None:
    with pytest.raises(VariationRuleError):
        parse_stored_review({**_VALID_STORED_REVIEW, "score": 120})


def test_parse_stored_review_accepts_numeric_string_score() -> None:
    # 同一个 _integer_in_range 也用在这里：数字字符串 "91" 要能当 91 用，不能拒绝。
    review = parse_stored_review({**_VALID_STORED_REVIEW, "score": "91"})
    assert review.score == 91


def test_parse_stored_review_accepts_valid_record() -> None:
    review = parse_stored_review(_VALID_STORED_REVIEW)
    assert review.score == 91
    assert review.reviewer == "审校模型"
