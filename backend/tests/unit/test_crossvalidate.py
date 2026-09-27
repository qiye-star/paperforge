"""交叉校验层——08b 文档 §6 的 7 个比对字段、图片四维裁决、questions_only 豁免。

一致性等级：``compare_question()`` 只产出 both_agree/conflict/vision_only/text_only
四种——``vision_single``（整份文档无法交叉校验）是文档级判定，发生在调用这个函数之前
（见 ``degrade.should_degrade_to_vision_single()``），不属于本模块的职责，其触发条件在
``test_degrade.py`` 里已经覆盖。
"""

from __future__ import annotations

import pytest

from jianti_domains.enums import AnswerSource, AssetRole, ContentKind, ExtractionAgreement, QuestionType
from jianti_domains.ingestion.crossvalidate import (
    FieldDiff,
    VerifyAction,
    compare_images,
    compare_question,
    derive_agreement,
    normalize_text,
    question_match_key,
)
from jianti_domains.ingestion.schema import ParsedImage, ParsedOption, ParsedQuestion

from ._extraction_factories import parsed_question


def _image(
    image_id: str,
    *,
    x: float = 10.0,
    y: float = 10.0,
    width: float = 20.0,
    height: float = 20.0,
    role_hint: AssetRole | None = AssetRole.QUESTION,
    option_key: str | None = None,
) -> ParsedImage:
    return ParsedImage(
        image_id=image_id,
        page_number=1,
        x=x,
        y=y,
        width=width,
        height=height,
        role_hint=role_hint,
        option_key=option_key,
    )


class TestNormalizeText:
    """comparableStem 移植（lib/question-variations.ts:16-18）逐字符对齐。"""

    def test_strips_whitespace_and_chinese_punctuation(self) -> None:
        assert normalize_text("已知，函数 f(x) 。") == "已知函数fx"

    def test_strips_ascii_punctuation_and_quotes(self) -> None:
        assert normalize_text("A, B; C: 'D' \"E\"") == "abcde"

    def test_strips_brackets_both_widths(self) -> None:
        assert normalize_text("【几何图】(选项A)[备注]") == "几何图选项a备注"

    def test_lowercases_latin_letters(self) -> None:
        assert normalize_text("ABC") == "abc"

    def test_nfkc_normalizes_fullwidth_forms(self) -> None:
        # 全角字母 Ａ-Ｚ 经 NFKC 归一化为半角，再小写折叠。
        assert normalize_text("Ａ选项") == "a选项"

    def test_empty_string_stays_empty(self) -> None:
        assert normalize_text("") == ""


class TestQuestionMatchKey:
    def test_leading_zero_and_fullwidth_variants_produce_same_key(self) -> None:
        assert question_match_key("英语部分", "01") == question_match_key("英语部分", "1")

    def test_different_numbers_produce_different_keys(self) -> None:
        assert question_match_key("英语部分", "1") != question_match_key("英语部分", "2")

    def test_different_sections_produce_different_keys(self) -> None:
        assert question_match_key("英语部分", "1") != question_match_key("数学部分", "1")


class TestCompareQuestionAgreementLevels:
    def test_both_present_and_identical_is_both_agree(self) -> None:
        text_q = parsed_question()
        vision_q = parsed_question()
        result = compare_question(text_q, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.BOTH_AGREE
        assert result.field_diffs == ()

    def test_differing_stem_is_conflict(self) -> None:
        text_q = parsed_question(stem="第一种题干")
        vision_q = parsed_question(stem="完全不同的题干内容")
        result = compare_question(text_q, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.CONFLICT
        assert any(d.field == "stem" for d in result.field_diffs)

    def test_text_side_missing_is_vision_only(self) -> None:
        vision_q = parsed_question()
        result = compare_question(None, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.VISION_ONLY
        assert result.field_diffs == ()

    def test_vision_side_missing_is_text_only(self) -> None:
        text_q = parsed_question()
        result = compare_question(text_q, None, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.TEXT_ONLY
        assert result.field_diffs == ()

    def test_both_missing_raises(self) -> None:
        with pytest.raises(ValueError):
            compare_question(None, None, content_kind=ContentKind.WITH_ANSWERS)

    def test_answer_source_passes_through_from_text_question(self) -> None:
        """决策 21：一道题可以两路一致、已自动入库，但答案是回抽出来的、权重较低——
        answer_source 与 agreement 是两个独立维度。
        """
        text_q = parsed_question(answer_source=AnswerSource.INFERRED)
        vision_q = parsed_question()
        result = compare_question(text_q, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.BOTH_AGREE
        assert result.answer_source is AnswerSource.INFERRED

    def test_answer_source_is_none_when_text_side_missing(self) -> None:
        vision_q = parsed_question()
        result = compare_question(None, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.answer_source is None


class TestSectionLabelField:
    def test_matching_section_label_agrees(self) -> None:
        result = compare_question(
            parsed_question(section_label="英语部分"),
            parsed_question(section_label="英语部分"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field == "section_label" for d in result.field_diffs)

    def test_differing_section_label_conflicts(self) -> None:
        result = compare_question(
            parsed_question(section_label="英语部分"),
            parsed_question(section_label="数学部分"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert result.agreement is ExtractionAgreement.CONFLICT
        assert any(d.field == "section_label" for d in result.field_diffs)


class TestNumberField:
    def test_leading_zero_normalized_before_comparison(self) -> None:
        """题号「归一化后精确（去前导零）」——"01" 与 "1" 应视为一致。"""
        result = compare_question(
            parsed_question(number="01"),
            parsed_question(number="1"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field == "number" for d in result.field_diffs)

    def test_different_numbers_conflict(self) -> None:
        result = compare_question(
            parsed_question(number="1"),
            parsed_question(number="2"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert any(d.field == "number" for d in result.field_diffs)


class TestStemField:
    def test_near_identical_stem_above_threshold_agrees(self) -> None:
        """OCR/转录误差导致的细微标点差异，归一化后相似度足够高，不该转人工。"""
        result = compare_question(
            parsed_question(stem="已知函数f(x)=2x+1，求f(3)的值。"),
            parsed_question(stem="已知函数f(x)=2x+1,求f(3)的值"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field == "stem" for d in result.field_diffs)

    def test_substantially_different_stem_below_threshold_conflicts(self) -> None:
        result = compare_question(
            parsed_question(stem="求下列函数的导数"),
            parsed_question(stem="阅读下面这首诗，回答问题"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        diffs = [d for d in result.field_diffs if d.field == "stem"]
        assert diffs and diffs[0].similarity is not None and diffs[0].similarity < 0.95


class TestOptionCountAndContentFields:
    def test_matching_option_count_and_content_agrees(self) -> None:
        options = (ParsedOption(key="A", content="选项A"), ParsedOption(key="B", content="选项B"))
        result = compare_question(
            parsed_question(options=options),
            parsed_question(options=options),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field in ("option_count", "options") for d in result.field_diffs)

    def test_differing_option_count_conflicts(self) -> None:
        result = compare_question(
            parsed_question(options=(ParsedOption(key="A", content="选项A"),)),
            parsed_question(
                options=(ParsedOption(key="A", content="选项A"), ParsedOption(key="B", content="选项B"))
            ),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert any(d.field == "option_count" for d in result.field_diffs)

    def test_differing_option_content_conflicts(self) -> None:
        result = compare_question(
            parsed_question(options=(ParsedOption(key="A", content="正确的选项内容"),)),
            parsed_question(options=(ParsedOption(key="A", content="完全不同的文字"),)),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        diffs = [d for d in result.field_diffs if d.field == "options"]
        assert diffs and diffs[0].similarity is not None and diffs[0].similarity < 0.95

    def test_differing_option_keys_conflicts_with_no_similarity(self) -> None:
        """选项 key 集合本身就分歧（比如题号切分点不同），不计算相似度——给一个数字反而
        是假精确。
        """
        result = compare_question(
            parsed_question(options=(ParsedOption(key="A", content="内容"),)),
            parsed_question(options=(ParsedOption(key="B", content="内容"),)),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        diffs = [d for d in result.field_diffs if d.field == "options"]
        assert diffs and diffs[0].similarity is None


class TestAnswerField:
    def test_choice_question_answer_letters_compared_ignoring_order(self) -> None:
        """字母集合比较，忽略顺序——"DA" 与 "AD" 应视为一致。"""
        result = compare_question(
            parsed_question(type=QuestionType.MULTIPLE, answer="DA"),
            parsed_question(type=QuestionType.MULTIPLE, answer="AD"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field == "answer" for d in result.field_diffs)

    def test_choice_question_different_letters_conflicts(self) -> None:
        result = compare_question(
            parsed_question(type=QuestionType.SINGLE, answer="A"),
            parsed_question(type=QuestionType.SINGLE, answer="B"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert any(d.field == "answer" for d in result.field_diffs)

    def test_choice_answer_with_option_text_compares_only_the_option_letter(self) -> None:
        """10d：文字层答案常带选项正文（「C. Beijing」），视觉常只给字母——Beijing 的 B 不能算进字母集合。"""
        result = compare_question(
            parsed_question(type=QuestionType.SINGLE, answer="C. Beijing"),
            parsed_question(type=QuestionType.SINGLE, answer="C"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field == "answer" for d in result.field_diffs)

    def test_non_choice_question_falls_back_to_normalized_text_comparison(self) -> None:
        """主观题没有字母可提取——退回归一化后的文本精确比较（本模块对文档口径的合理
        扩展，见 crossvalidate.py::_compare_answer 的说明）。
        """
        result = compare_question(
            parsed_question(type=QuestionType.FILL, answer="x=3，y=5"),
            parsed_question(type=QuestionType.FILL, answer="x = 3, y = 5"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert not any(d.field == "answer" for d in result.field_diffs)

    def test_questions_only_exempts_answer_field(self) -> None:
        """决策 21 / 08b 文档 §7.2：questions_only 文档整体豁免答案字段，即使两路答案
        完全不同也不产出 diff、不影响 agreement。
        """
        result = compare_question(
            parsed_question(type=QuestionType.SINGLE, answer="A"),
            parsed_question(type=QuestionType.SINGLE, answer="B"),
            content_kind=ContentKind.QUESTIONS_ONLY,
        )
        assert not any(d.field == "answer" for d in result.field_diffs)
        assert result.agreement is ExtractionAgreement.BOTH_AGREE

    def test_with_answers_content_kind_does_not_exempt(self) -> None:
        """对照组：同样的答案差异，content_kind 不是 questions_only 时必须转 conflict——
        证明上面的豁免确实是 content_kind 生效，不是答案比较逻辑本身坏了。
        """
        result = compare_question(
            parsed_question(type=QuestionType.SINGLE, answer="A"),
            parsed_question(type=QuestionType.SINGLE, answer="B"),
            content_kind=ContentKind.WITH_ANSWERS,
        )
        assert result.agreement is ExtractionAgreement.CONFLICT


class TestScoreField:
    def test_matching_score_agrees(self) -> None:
        result = compare_question(
            parsed_question(score=3.0), parsed_question(score=3.0), content_kind=ContentKind.WITH_ANSWERS
        )
        assert not any(d.field == "score" for d in result.field_diffs)

    def test_differing_score_conflicts(self) -> None:
        result = compare_question(
            parsed_question(score=3.0), parsed_question(score=5.0), content_kind=ContentKind.WITH_ANSWERS
        )
        assert any(d.field == "score" for d in result.field_diffs)

    def test_both_none_score_agrees(self) -> None:
        """2024 卷等无分值标记的情形——两侧都是 None 应视为一致，不是"缺失即冲突"。"""
        result = compare_question(
            parsed_question(score=None), parsed_question(score=None), content_kind=ContentKind.WITH_ANSWERS
        )
        assert not any(d.field == "score" for d in result.field_diffs)


class TestImageArbitration:
    def test_matching_images_by_option_key_agree(self) -> None:
        text_img = _image("t1", option_key="A", role_hint=AssetRole.OPTION)
        vision_img = _image("v1", x=11.0, y=9.0, option_key="A", role_hint=AssetRole.OPTION)
        comparisons = compare_images((text_img,), (vision_img,))
        assert len(comparisons) == 1
        assert comparisons[0].needs_human_review is False

    def test_matching_images_by_bbox_overlap_when_no_option_key(self) -> None:
        text_img = _image("t1", x=10.0, y=10.0, width=20.0, height=20.0)
        vision_img = _image("v1", x=12.0, y=11.0, width=19.0, height=21.0)
        comparisons = compare_images((text_img,), (vision_img,))
        assert len(comparisons) == 1
        assert comparisons[0].text_image is text_img
        assert comparisons[0].vision_image is vision_img

    def test_role_mismatch_needs_human_review(self) -> None:
        text_img = _image("t1", role_hint=AssetRole.QUESTION)
        vision_img = _image("v1", x=10.0, y=10.0, role_hint=AssetRole.ANSWER)
        comparisons = compare_images((text_img,), (vision_img,))
        assert comparisons[0].role_agrees is False
        assert comparisons[0].needs_human_review is True

    def test_unmatched_image_needs_human_review(self) -> None:
        """路径 A 找到一张图，路径 B 完全没有对应——归属不一致，转人工。"""
        text_img = _image("t1", x=10.0, y=10.0)
        vision_img = _image("v1", x=80.0, y=80.0)  # 位置完全不重叠
        comparisons = compare_images((text_img,), (vision_img,))
        assert len(comparisons) == 2
        assert all(c.needs_human_review for c in comparisons)

    def test_no_images_on_either_side_produces_no_comparisons(self) -> None:
        assert compare_images((), ()) == ()

    def test_question_level_conflict_when_images_mismatch(self) -> None:
        """图片维度的裁决要能推高整题的 agreement——不只是 compare_images 自己知道。"""
        text_q = parsed_question(images=(_image("t1", role_hint=AssetRole.QUESTION),))
        vision_q = parsed_question(images=(_image("v1", x=10.0, y=10.0, role_hint=AssetRole.ANSWER),))
        result = compare_question(text_q, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.CONFLICT
        assert any(d.field == "images" for d in result.field_diffs)

    def test_question_level_agrees_when_images_match(self) -> None:
        img = _image("shared", role_hint=AssetRole.QUESTION)
        text_q = parsed_question(images=(img,))
        vision_q = parsed_question(images=(img,))
        result = compare_question(text_q, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.BOTH_AGREE


class TestDeriveAgreement:
    """08b 第二阶段：清单驱动核实协议下的一致性判定——见 crossvalidate.py 模块
    docstring「08b 第二阶段」一节的完整映射表。"""

    def test_confirm_is_both_agree_with_no_diffs(self) -> None:
        text_q = parsed_question()
        result = derive_agreement(VerifyAction.CONFIRM, text_q, None, content_kind=ContentKind.WITH_ANSWERS)
        assert result.agreement is ExtractionAgreement.BOTH_AGREE
        assert result.field_diffs == ()

    def test_not_visible_is_conflict_with_an_explanatory_diff(self) -> None:
        text_q = parsed_question()
        result = derive_agreement(
            VerifyAction.NOT_VISIBLE, text_q, None, content_kind=ContentKind.WITH_ANSWERS
        )
        assert result.agreement is ExtractionAgreement.CONFLICT
        assert len(result.field_diffs) == 1
        assert result.field_diffs[0].field == "existence"

    def test_correct_is_conflict_and_reuses_compare_fields_for_diffs(self) -> None:
        text_q = parsed_question(stem="原始题干")
        corrected_q = parsed_question(stem="视觉纠正后的题干")
        result = derive_agreement(
            VerifyAction.CORRECT, text_q, corrected_q, content_kind=ContentKind.WITH_ANSWERS
        )
        assert result.agreement is ExtractionAgreement.CONFLICT
        assert any(d.field == "stem" for d in result.field_diffs)

    def test_correct_with_no_field_difference_is_both_agree(self) -> None:
        """决策 25（10d）：模型回 CORRECT，但纠正后 7 个字段全部一致（真实跑批 2023答案 71 条里有
        50 条是这样）——按 08b §6.1「全字段一致」判 BOTH_AGREE，不再一律判 CONFLICT。"""
        text_q = parsed_question()
        corrected_q = parsed_question()  # 逐字段相同，compare_fields 应该算出空 diff
        result = derive_agreement(
            VerifyAction.CORRECT, text_q, corrected_q, content_kind=ContentKind.WITH_ANSWERS
        )
        assert result.agreement is ExtractionAgreement.BOTH_AGREE
        assert result.field_diffs == ()

    def test_correct_that_only_changes_quotes_and_spacing_is_both_agree(self) -> None:
        """2023答案 英语第 13 题实测：纠正只把弯引号换成直引号、补了一个空格——归一化后相同。"""
        text_q = parsed_question(stem="If “taxi” has two syllables. Howmany syllables?")
        corrected_q = parsed_question(stem='If "taxi" has two syllables. How many syllables?')
        result = derive_agreement(
            VerifyAction.CORRECT, text_q, corrected_q, content_kind=ContentKind.WITH_ANSWERS
        )
        assert result.agreement is ExtractionAgreement.BOTH_AGREE

    def test_correct_without_corrected_question_raises(self) -> None:
        text_q = parsed_question()
        with pytest.raises(ValueError, match="corrected_question"):
            derive_agreement(VerifyAction.CORRECT, text_q, None, content_kind=ContentKind.WITH_ANSWERS)

    def test_answer_source_always_comes_from_text_question(self) -> None:
        text_q = parsed_question(answer_source=AnswerSource.INFERRED)
        result = derive_agreement(VerifyAction.CONFIRM, text_q, None, content_kind=ContentKind.WITH_ANSWERS)
        assert result.answer_source is AnswerSource.INFERRED


class TestSuspiciousDiffs:
    """10d §五「可疑纠正」：视觉一侧的值像是凭空出来的差异单独标出来。"""

    @staticmethod
    def _diff(field: str, text_q: ParsedQuestion, vision_q: ParsedQuestion) -> FieldDiff:
        result = compare_question(text_q, vision_q, content_kind=ContentKind.WITH_ANSWERS)
        return next(diff for diff in result.field_diffs if diff.field == field)

    def test_ocr_level_stem_difference_is_not_suspicious(self) -> None:
        text_q = parsed_question(stem="已知集合A等于1到5的整数")
        vision_q = parsed_question(stem="已知集合B等于1到5的整数")
        assert self._diff("stem", text_q, vision_q).suspicious is False

    def test_rewritten_stem_is_suspicious(self) -> None:
        text_q = parsed_question(stem="下列拼音错误的一项是")
        vision_q = parsed_question(stem="计算圆的面积并化简")
        assert self._diff("stem", text_q, vision_q).suspicious is True

    def test_numbers_missing_from_the_text_layer_are_suspicious(self) -> None:
        text_q = parsed_question(stem="比例是300:1，求实际距离")
        vision_q = parsed_question(stem="比例是500:1，求实际距离")
        assert self._diff("stem", text_q, vision_q).suspicious is True

    def test_answer_letter_outside_the_options_is_suspicious(self) -> None:
        in_range = self._diff("answer", parsed_question(answer="A"), parsed_question(answer="B"))
        out_of_range = self._diff("answer", parsed_question(answer="A"), parsed_question(answer="E"))
        assert (in_range.suspicious, out_of_range.suspicious) == (False, True)
