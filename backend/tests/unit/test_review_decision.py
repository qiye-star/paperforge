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
