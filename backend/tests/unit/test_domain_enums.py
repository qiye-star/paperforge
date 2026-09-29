"""枚举必须住在 domains，adapters 只是 re-export——两边必须是同一个对象。"""

from jianti_adapters.db import enums as db_enums
from jianti_domains import enums as domain_enums

_MOVED = (
    "DocumentStatus", "DocumentJobStatus", "ExtractionRunStatus", "ContentKind",
    "QuestionStatus", "QuestionType", "AnswerStatus", "QuestionVisibility",
    "AssetKind", "AssetRole", "AssetSource",
    "ExtractionAgreement", "ExtractionVariantSource", "AnswerSource",
    "VariationReviewStatus", "VariationQualityMode", "VariationRunStatus", "VariationCandidateStatus",
    # docs/plan/13 §4.2：作业闭环的枚举上提（规则层 teaching/ 要用），后两个是新枚举。
    "AssignmentStatus", "AnswerMode", "SubmissionStatus", "GradedBy", "MistakeSource", "PracticeMode",
    # 13 追加需求「评语模板」。
    "CommentTemplateKind",
)


def test_adapters_reexport_the_same_enum_objects() -> None:
    for name in _MOVED:
        assert getattr(db_enums, name) is getattr(domain_enums, name), name


def test_enum_values_unchanged() -> None:
    assert domain_enums.DocumentJobStatus.RETRY_WAIT.value == "retry_wait"
    assert domain_enums.AssetRole.OPTION.value == "option"
    assert domain_enums.ExtractionAgreement.VISION_SINGLE.value == "vision_single"


def test_submission_status_is_the_seven_state_machine() -> None:
    """docs/plan/13 R1：7 态，旧值 ``graded`` 删掉（15 阶段导入旧数据时 ``graded → published``）。"""
    assert [s.value for s in domain_enums.SubmissionStatus] == [
        "assigned", "in_progress", "submitted", "ai_grading", "ai_graded", "reviewed", "published",
    ]
    assert [m.value for m in domain_enums.MistakeSource] == ["assignment", "practice"]
    assert [m.value for m in domain_enums.PracticeMode] == [
        "by_tag", "by_mistake", "random", "assignment_retry",
    ]
