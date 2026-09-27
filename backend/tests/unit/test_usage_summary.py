"""用量汇总（docs/rebuild/10c §2.3）。前三个用例逐字翻译旧 ``tests/model-usage-summary.test.mjs``，

断言数值一致（backend/tests/CLAUDE.md：旧测试是规格说明）。
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal
from uuid import UUID, uuid4

from jianti_domains.billing.usage_summary import ProfileLabel, UsageRow, summarize_usage, usage_day
from jianti_domains.model_calls import UsagePurpose

MODEL_A = UUID("00000000-0000-0000-0000-00000000000a")
LABEL_A = ProfileLabel(id=MODEL_A, display_name="Model A", provider="openai-responses", model="vision-a")
TODAY = date(2026, 8, 11)


def _at(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


def _row(
    *,
    document_id: UUID | None,
    page_number: int | None,
    cost: str | None,
    created_at: str,
    inp: int = 100,
    out: int = 20,
    cin: int = 10,
    cout: int = 5,
    purpose: UsagePurpose = UsagePurpose.PAGE_EXTRACTION,
    profile_id: UUID | None = MODEL_A,
    page_count: int = 1,
    provider: str = "openai-responses",
    model: str = "vision-a",
) -> UsageRow:
    return UsageRow(
        model_profile_id=profile_id,
        provider=provider,
        model=model,
        purpose=purpose,
        document_id=document_id,
        page_number=page_number,
        page_count=page_count,
        input_tokens=inp,
        output_tokens=out,
        cached_input_tokens=cin,
        cached_output_tokens=cout,
        cost_cny=Decimal(cost) if cost is not None else None,
        created_at=_at(created_at),
    )


def test_day_key_uses_beijing_time() -> None:
    assert usage_day(_at("2026-08-10T16:30:00.000Z")) == date(2026, 8, 11)


def test_counts_unique_processed_pages_and_includes_retries_in_page_cost() -> None:
    paper = uuid4()
    rows = [
        _row(document_id=paper, page_number=1, cost="0.01", created_at="2026-08-11T01:00:00.000Z"),
        _row(document_id=paper, page_number=1, cost="0.02", created_at="2026-08-11T01:01:00.000Z"),
        _row(document_id=paper, page_number=2, cost="0.03", created_at="2026-08-11T01:02:00.000Z"),
    ]
    summary = summarize_usage(rows, labels={MODEL_A: LABEL_A}, seed=[LABEL_A], today=TODAY).items[0]
    assert summary.processed_pages == 2
    assert summary.total_tokens == 405
    assert summary.average_cost_per_page == Decimal("0.03")
    assert summary.today_cost_cny == Decimal("0.06")


def test_unpriced_usage_reports_tokens_without_inventing_costs() -> None:
    rows = [
        _row(document_id=uuid4(), page_number=1, cost=None, created_at="2026-08-11T02:00:00.000Z",
             inp=500, out=100, cin=0, cout=0),
    ]  # fmt: skip
    summary = summarize_usage(rows, labels={MODEL_A: LABEL_A}, seed=[LABEL_A], today=TODAY).items[0]
    assert summary.today_tokens == 600
    assert summary.cost_cny is None
    assert summary.average_cost_per_page is None


def test_average_page_cost_excludes_pages_captured_before_pricing_was_configured() -> None:
    paper = uuid4()
    common = {"document_id": paper, "created_at": "2026-08-11T03:00:00.000Z", "cin": 0, "cout": 0}
    rows = [_row(page_number=1, cost=None, **common), _row(page_number=2, cost="0.04", **common)]  # type: ignore[arg-type]
    summary = summarize_usage(rows, labels={MODEL_A: LABEL_A}, seed=[LABEL_A], today=TODAY).items[0]
    assert summary.processed_pages == 2
    assert summary.priced_pages == 1
    assert summary.average_cost_per_page == Decimal("0.04")


# ── 新系统新增的口径 ────────────────────────────────────────────────────────


def test_whole_document_extraction_expands_to_page_count() -> None:
    rows = [
        _row(
            document_id=uuid4(),
            page_number=None,
            page_count=19,
            cost="1.9",
            created_at="2026-08-11T03:00:00Z",
        )
    ]
    summary = summarize_usage(rows, labels={MODEL_A: LABEL_A}, today=TODAY).items[0]
    assert (summary.processed_pages, summary.priced_pages) == (19, 19)
    assert summary.average_cost_per_page == Decimal("0.1")


def test_non_extraction_calls_count_tokens_but_not_pages() -> None:
    rows = [_row(document_id=None, page_number=None, cost="0.01", created_at="2026-08-11T03:00:00Z",
                 purpose=UsagePurpose.CONNECTION_TEST)]  # fmt: skip
    summary = summarize_usage(rows, labels={MODEL_A: LABEL_A}, today=TODAY).items[0]
    assert (summary.total_tokens, summary.call_count, summary.processed_pages) == (135, 1, 0)
    assert summary.cost_cny == Decimal("0.01")


def test_deleted_profiles_merge_into_one_bucket_per_provider_model() -> None:
    rows = [
        _row(
            document_id=None,
            page_number=None,
            cost="0.01",
            created_at="2026-08-11T03:00:00Z",
            profile_id=uuid4(),
        ),
        _row(
            document_id=None,
            page_number=None,
            cost="0.02",
            created_at="2026-08-11T03:00:00Z",
            profile_id=uuid4(),
        ),
    ]
    items = summarize_usage(rows, labels={}, today=TODAY).items
    assert len(items) == 1
    bucket = items[0]
    assert (bucket.profile_key, bucket.deleted, bucket.display_name) == (
        "deleted:openai-responses:vision-a",
        True,
        None,
    )
    assert (bucket.call_count, bucket.cost_cny) == (2, Decimal("0.03"))


def test_seeded_profiles_without_usage_still_appear() -> None:
    other = ProfileLabel(id=uuid4(), display_name="Unused", provider="anthropic-messages", model="claude")
    items = summarize_usage([], labels={}, seed=[LABEL_A, other], today=TODAY).items
    assert [(item.display_name, item.total_tokens, item.cost_cny) for item in items] == [
        ("Model A", 0, None),
        ("Unused", 0, None),
    ]


def test_daily_series_and_totals() -> None:
    paper = uuid4()
    rows = [
        _row(
            document_id=paper, page_number=1, cost="0.01", created_at="2026-08-10T15:59:00Z"
        ),  # 8/10 北京时间
        _row(document_id=paper, page_number=2, cost=None, created_at="2026-08-10T16:01:00Z"),  # 8/11 北京时间
        _row(document_id=paper, page_number=3, cost="0.02", created_at="2026-08-11T01:00:00Z"),
    ]
    summary = summarize_usage(rows, labels={MODEL_A: LABEL_A}, today=TODAY)
    assert [(d.day, [(p.tokens, p.cost_cny, p.call_count) for p in d.points]) for d in summary.daily] == [
        (date(2026, 8, 10), [(135, Decimal("0.01"), 1)]),
        (date(2026, 8, 11), [(270, Decimal("0.02"), 2)]),
    ]
    totals = summary.totals
    assert (totals.total_tokens, totals.call_count, totals.processed_pages, totals.priced_pages) == (
        405,
        3,
        3,
        2,
    )
    assert totals.cost_cny == Decimal("0.03")
    assert totals.average_cost_per_page == Decimal("0.015")
    assert (totals.today_tokens, totals.today_cost_cny) == (270, Decimal("0.02"))


def test_zero_cost_total_stays_zero_not_none() -> None:
    rows = [_row(document_id=None, page_number=None, cost="0", created_at="2026-08-11T03:00:00Z")]
    assert summarize_usage(rows, labels={MODEL_A: LABEL_A}, today=TODAY).totals.cost_cny == Decimal("0")


def test_today_outside_the_month_leaves_today_numbers_at_zero() -> None:
    rows = [
        _row(
            document_id=None,
            page_number=None,
            cost="0.01",
            created_at=datetime(2026, 7, 1, tzinfo=UTC).isoformat(),
        )
    ]
    totals = summarize_usage(rows, labels={MODEL_A: LABEL_A}, today=None).totals
    assert (totals.today_tokens, totals.today_cost_cny) == (0, None)
