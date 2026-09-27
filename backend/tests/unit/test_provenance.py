"""``jianti_domains.bank.provenance.is_variation_question``。

旧 lib/question-provenance.ts:isVariationQuestion。领域不变量「变式不能套娃」：本地父链可能因
分享/删除而断，其余三个字段仍要能认出这是一道变式题。
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from jianti_domains.bank.provenance import is_variation_question

_ALL_ABSENT: dict[str, object] = {
    "parent_question_id": None,
    "parent_external_id": None,
    "variation_kind": None,
    "variation_review": None,
}


@pytest.mark.parametrize(
    "field,value",
    [
        ("parent_question_id", "q-1"),
        ("parent_external_id", "ext-1"),
        ("variation_kind", "similar:更难一点"),
        ("variation_review", {"mode": "rules", "status": "rules_passed"}),
    ],
)
def test_each_field_present_alone_is_true(field: str, value: object) -> None:
    fields = dict(_ALL_ABSENT)
    fields[field] = value
    assert is_variation_question(**fields) is True


def test_all_none_or_empty_string_is_false() -> None:
    assert (
        is_variation_question(
            parent_question_id=None,
            parent_external_id="",
            variation_kind=None,
            variation_review="",
        )
        is False
    )
    assert is_variation_question(**_ALL_ABSENT) is False


def test_empty_variation_review_dict_is_true() -> None:  # 旧实现 `Boolean(obj)`，空对象为真（钉住）
    fields = dict(_ALL_ABSENT)
    fields["variation_review"] = {}
    assert is_variation_question(**fields) is True


def test_parent_question_id_uuid_is_true() -> None:
    fields = dict(_ALL_ABSENT)
    fields["parent_question_id"] = uuid4()
    assert is_variation_question(**fields) is True
