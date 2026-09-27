"""枚举必须住在 domains，adapters 只是 re-export——两边必须是同一个对象。"""

from jianti_adapters.db import enums as db_enums
from jianti_domains import enums as domain_enums

_MOVED = (
    "DocumentStatus", "DocumentJobStatus", "ExtractionRunStatus", "ContentKind",
    "QuestionStatus", "QuestionType", "AnswerStatus", "QuestionVisibility",
    "AssetKind", "AssetRole", "AssetSource",
    "ExtractionAgreement", "ExtractionVariantSource", "AnswerSource",
    "VariationReviewStatus", "VariationQualityMode", "VariationRunStatus", "VariationCandidateStatus",
)


def test_adapters_reexport_the_same_enum_objects() -> None:
    for name in _MOVED:
        assert getattr(db_enums, name) is getattr(domain_enums, name), name


def test_enum_values_unchanged() -> None:
    assert domain_enums.DocumentJobStatus.RETRY_WAIT.value == "retry_wait"
    assert domain_enums.AssetRole.OPTION.value == "option"
    assert domain_enums.ExtractionAgreement.VISION_SINGLE.value == "vision_single"
