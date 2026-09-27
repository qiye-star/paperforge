"""status / needs_human_review / answer_status 只能从这一个函数出来。"""
from jianti_domains.enums import AnswerStatus, ExtractionAgreement, QuestionStatus
from jianti_domains.ingestion.review import decide_review


def _q(answer: str = "A"):
    from tests.unit._extraction_factories import parsed_question  # 见 Step 3
    return parsed_question(answer=answer)


def test_stage_08_is_always_vision_single_and_therefore_pending() -> None:
    d = decide_review(ExtractionAgreement.VISION_SINGLE, _q())
    assert d.status is QuestionStatus.PENDING and d.needs_human_review is True


def test_both_agree_auto_ingests() -> None:
    d = decide_review(ExtractionAgreement.BOTH_AGREE, _q())
    assert d.status is QuestionStatus.APPROVED and d.needs_human_review is False


def test_empty_answer_is_marked_missing() -> None:
    blank = decide_review(ExtractionAgreement.VISION_SINGLE, _q(answer="  "))
    present = decide_review(ExtractionAgreement.VISION_SINGLE, _q(answer="A"))
    assert blank.answer_status is AnswerStatus.MISSING
    assert present.answer_status is AnswerStatus.PRESENT


# ── 10d：两路一致也不自动入库的两种题（review.py 模块 docstring 最后一节） ──


def test_with_answers_paper_holds_an_answerless_question_even_when_both_paths_agree() -> None:
    held = decide_review(ExtractionAgreement.BOTH_AGREE, _q(answer=" "), answer_required=True)
    assert held.status is QuestionStatus.PENDING and held.needs_human_review is True
    assert held.answer_status is AnswerStatus.MISSING
    passed = decide_review(ExtractionAgreement.BOTH_AGREE, _q(answer="A"), answer_required=True)
    assert passed.status is QuestionStatus.APPROVED and passed.needs_human_review is False


def test_questions_only_paper_still_auto_ingests_answerless_questions() -> None:
    """决策 21 的答案豁免不受影响：纯试卷不传 answer_required。"""
    d = decide_review(ExtractionAgreement.BOTH_AGREE, _q(answer=""))
    assert d.status is QuestionStatus.APPROVED and d.answer_status is AnswerStatus.MISSING


def test_swallow_flag_from_path_a_holds_a_both_agree_question() -> None:
    d = decide_review(ExtractionAgreement.BOTH_AGREE, _q(), text_flagged=True)
    assert d.status is QuestionStatus.PENDING and d.needs_human_review is True
    assert d.answer_status is AnswerStatus.PRESENT
