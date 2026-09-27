"""变式来源判定（docs/rebuild/11 §3，领域不变量「变式不能套娃」）。

从旧 lib/question-provenance.ts:isVariationQuestion 逐字移植：本地父链（``parent_question_id``）可能因分享
或删除而断，其余三个字段仍要能认出这是一道变式题（防套娃，见风险登记册）。
"""

from __future__ import annotations


def _present(value: object) -> bool:
    """JS ``Boolean(value)`` 在这四个字段上的语义：``None``/空串为假；UUID、dict（含 ``{}``）为真。

    Python ``bool({})`` 是 ``False``，所以不能直接 ``bool(x)``——旧实现 `variationReview`
    是一个 JS 对象，只要字段存在（哪怕是 `{}`）就是真值；这里必须单独判一次「是不是空串」，
    其余非 None 值一律当真。
    """
    if value is None:
        return False
    if isinstance(value, str):
        return value != ""
    return True


def is_variation_question(
    *,
    parent_question_id: object,
    parent_external_id: object,
    variation_kind: object,
    variation_review: object,
) -> bool:
    """旧 lib/question-provenance.ts：本地父链可能因删除而断，其余三个字段仍要能认出变式（防套娃）。"""
    fields = (parent_question_id, parent_external_id, variation_kind, variation_review)
    return any(_present(v) for v in fields)
