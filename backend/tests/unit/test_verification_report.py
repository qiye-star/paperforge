"""``build_verification_report()``——08b 第二阶段清单驱动核实协议下的完整性校验。

对照 ``test_numbering.py`` 里 ``build_numbering_report`` 的"只抛两种异常"设计，这里
换成新协议真正需要拦截的两种：引用不存在的 manifest_id、同一个 id 被核实两次。
"""

from __future__ import annotations

import pytest

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.enums import ExtractionVariantSource
from jianti_domains.ingestion.crossvalidate import VerifyAction
from jianti_domains.ingestion.manifest import VerificationManifest, build_manifest
from jianti_domains.ingestion.numbering import build_verification_report
from jianti_domains.ingestion.schema import ParsedQuestion, ParsedSection, ParseResult

from ._extraction_factories import parsed_question, parsed_section

_DEFAULT_QUESTIONS = (
    parsed_question(section_label="正式题目", number="1"),
    parsed_question(section_label="正式题目", number="2"),
    parsed_question(section_label="正式题目", number="3"),
)


def _manifest(
    *,
    sections: tuple[ParsedSection, ...] | None = None,
    questions: tuple[ParsedQuestion, ...] = _DEFAULT_QUESTIONS,
) -> VerificationManifest:
    return build_manifest(
        ParseResult(
            source=ExtractionVariantSource.TEXT,
            content_kind=None,
            sections=sections if sections is not None else (parsed_section(1, "正式题目"),),
            questions=questions,
        )
    )


def test_all_confirmed_leaves_nothing_unresponded() -> None:
    manifest = _manifest()
    responses = [(item.manifest_id, VerifyAction.CONFIRM) for item in manifest.items]

    report = build_verification_report(manifest, responses, extra_count=0)

    assert report.manifest_size == 3
    assert len(report.confirmed) == 3
    assert report.corrected == ()
    assert report.not_visible == ()
    assert report.unresponded == ()


def test_mixed_actions_are_bucketed_correctly() -> None:
    manifest = _manifest()
    ids = [item.manifest_id for item in manifest.items]
    responses = [
        (ids[0], VerifyAction.CONFIRM),
        (ids[1], VerifyAction.CORRECT),
        # ids[2] 没有被回应
    ]

    report = build_verification_report(manifest, responses, extra_count=2)

    assert report.confirmed == (ids[0],)
    assert report.corrected == (ids[1],)
    assert report.unresponded == (ids[2],)
    assert report.extra_count == 2


def test_not_visible_action_is_bucketed() -> None:
    manifest = _manifest(questions=(parsed_question(section_label="正式题目", number="1"),))
    manifest_id = manifest.items[0].manifest_id

    report = build_verification_report(manifest, [(manifest_id, VerifyAction.NOT_VISIBLE)], extra_count=0)

    assert report.not_visible == (manifest_id,)


def test_unknown_manifest_id_raises_extraction_protocol_error() -> None:
    manifest = _manifest()

    with pytest.raises(ExtractionProtocolError, match="不存在"):
        build_verification_report(manifest, [("s99-q99", VerifyAction.CONFIRM)], extra_count=0)


def test_duplicate_response_for_same_id_raises() -> None:
    manifest = _manifest(questions=(parsed_question(section_label="正式题目", number="1"),))
    manifest_id = manifest.items[0].manifest_id
    responses = [(manifest_id, VerifyAction.CONFIRM), (manifest_id, VerifyAction.CORRECT)]

    with pytest.raises(ExtractionProtocolError, match="不止一次"):
        build_verification_report(manifest, responses, extra_count=0)


def test_empty_manifest_with_no_extras_raises() -> None:
    """呼应 build_numbering_report 的 accepted_total == 0——这次识别完全没有产出任何
    合法内容，同样判定为失败。"""
    manifest = _manifest(questions=())

    with pytest.raises(ExtractionProtocolError, match="没有任何合法题目"):
        build_verification_report(manifest, [], extra_count=0)


def test_empty_manifest_with_extras_does_not_raise() -> None:
    """清单本身是空的（路径 A 一道题都没找到），但视觉上报了 extra 题目——
    这仍然是一次有实质产出的识别，不该被判定为"没有任何合法题目"。"""
    manifest = _manifest(questions=())

    report = build_verification_report(manifest, [], extra_count=5)

    assert report.manifest_size == 0
    assert report.extra_count == 5


def test_as_diagnostics_uses_camel_case_keys() -> None:
    manifest = _manifest(questions=(parsed_question(section_label="正式题目", number="1"),))
    manifest_id = manifest.items[0].manifest_id
    report = build_verification_report(manifest, [(manifest_id, VerifyAction.CONFIRM)], extra_count=1)

    diagnostics = report.as_diagnostics()

    assert diagnostics["manifestSize"] == 1
    assert diagnostics["confirmed"] == [manifest_id]
    assert diagnostics["notVisible"] == []
    assert diagnostics["extraCount"] == 1
