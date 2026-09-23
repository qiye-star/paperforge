"""``jianti_api.pagination`` —— ``Pagination.build`` 的边界值 + ``parse_sort`` 的解析/校验。"""

from __future__ import annotations

import pytest

from jianti_api.pagination import PageParams, Pagination, SortKey, parse_sort
from jianti_core.errors import ValidationError


def test_pagination_build_computes_ceiling_page_count() -> None:
    params = PageParams(page=1, page_size=30)
    pagination = Pagination.build(params, total=100)
    assert pagination.page_count == 4  # ceil(100/30)


def test_pagination_build_zero_total_is_zero_pages_not_one() -> None:
    params = PageParams(page=1, page_size=30)
    pagination = Pagination.build(params, total=0)
    assert pagination.page_count == 0


def test_pagination_build_exact_multiple() -> None:
    params = PageParams(page=1, page_size=30)
    pagination = Pagination.build(params, total=90)
    assert pagination.page_count == 3


def test_pagination_build_single_remainder_row() -> None:
    params = PageParams(page=1, page_size=30)
    pagination = Pagination.build(params, total=1)
    assert pagination.page_count == 1


def test_pagination_serializes_to_camel_case() -> None:
    pagination = Pagination(page=1, page_size=30, total=1, page_count=1)
    dumped = pagination.model_dump(by_alias=True)
    assert dumped == {"page": 1, "pageSize": 30, "total": 1, "pageCount": 1}


def test_page_params_defaults() -> None:
    params = PageParams()
    assert params.page == 1
    assert params.page_size == 30
    assert params.sort is None


def test_page_params_rejects_page_size_over_100() -> None:
    with pytest.raises(Exception):  # noqa: B017 -- pydantic ValidationError, 形状与来源不是本测试重点
        PageParams(page_size=9999)


def test_page_params_rejects_page_below_one() -> None:
    with pytest.raises(Exception):  # noqa: B017
        PageParams(page=0)


def test_page_params_sort_pattern_rejects_malformed_input() -> None:
    with pytest.raises(Exception):  # noqa: B017
        PageParams(sort=";drop table questions;--")


def test_page_params_sort_pattern_accepts_comma_separated_with_leading_dash() -> None:
    params = PageParams(sort="-updatedAt,title")
    assert params.sort == "-updatedAt,title"


# ── parse_sort ──────────────────────────────────────────────────


_ALLOWED = frozenset({"updatedAt", "title", "createdAt"})


def test_parse_sort_none_uses_default_plus_id_tiebreaker() -> None:
    result = parse_sort(None, allowed=_ALLOWED)
    assert result == (SortKey(field="id", descending=False),)


def test_parse_sort_none_with_explicit_default() -> None:
    default = (SortKey(field="createdAt", descending=True),)
    result = parse_sort(None, allowed=_ALLOWED, default=default)
    assert result == (SortKey(field="createdAt", descending=True), SortKey(field="id", descending=False))


def test_parse_sort_single_ascending_field() -> None:
    result = parse_sort("title", allowed=_ALLOWED)
    assert result == (SortKey(field="title", descending=False), SortKey(field="id", descending=False))


def test_parse_sort_leading_dash_is_descending() -> None:
    result = parse_sort("-updatedAt", allowed=_ALLOWED)
    assert result[0] == SortKey(field="updatedAt", descending=True)


def test_parse_sort_multiple_comma_separated_fields() -> None:
    result = parse_sort("-updatedAt,title", allowed=_ALLOWED)
    assert result == (
        SortKey(field="updatedAt", descending=True),
        SortKey(field="title", descending=False),
        SortKey(field="id", descending=False),
    )


def test_parse_sort_unknown_field_raises_validation_error_with_allowed_list() -> None:
    with pytest.raises(ValidationError) as excinfo:
        parse_sort("bogus", allowed=_ALLOWED)
    assert excinfo.value.extra["sort_field"] == "bogus"
    assert excinfo.value.extra["allowed"] == sorted(_ALLOWED)


def test_parse_sort_duplicate_field_raises_validation_error() -> None:
    with pytest.raises(ValidationError) as excinfo:
        parse_sort("title,title", allowed=_ALLOWED)
    assert excinfo.value.extra["sort_field"] == "title"


def test_parse_sort_explicit_id_is_not_duplicated() -> None:
    result = parse_sort("id", allowed=frozenset({"id"}))
    assert result == (SortKey(field="id", descending=False),)


def test_parse_sort_explicit_descending_id_still_gets_no_extra_tiebreaker() -> None:
    result = parse_sort("-id", allowed=frozenset({"id"}))
    assert result == (SortKey(field="id", descending=True),)
