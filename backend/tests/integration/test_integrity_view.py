"""document_integrity / document_section_integrity 两个视图（0002_invariants.py）。

只断言原始事实（视图的全部职责），判定逻辑在 jianti_domains.ingestion.integrity
的纯函数里，由 tests/unit/test_integrity.py 单测——这条边界本身也是本文件要验证的：
IntegrityRepository（此处直接查视图代替，因为 repository 类留给后续阶段实现）
读出来的形状必须和纯函数期望的输入一致。

查询一律走 seed.session（而不是 catalog_conn）——两个视图是数据依赖的（要能看见
本测试刚写入、尚未提交的行），而 catalog_conn 是独立于测试事务之外的只读连接，
按 PostgreSQL 的 MVCC 语义看不到另一个事务里未提交的数据；catalog_conn 留给
test_column_types.py 那类只关心 schema 本身、与具体测试数据无关的查询。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import text

from jianti_domains.ingestion.integrity import (
    DocumentIntegrity,
    SectionIntegrity,
    review_ready,
    section_gaps,
)


async def _load_document_integrity(session, document_id) -> dict[str, Any]:
    row = (
        await session.execute(
            text(
                "SELECT page_count, stored_pages, page_numbers, complete_pages "
                "FROM document_integrity WHERE document_id = :id"
            ),
            {"id": str(document_id)},
        )
    ).mappings().one()
    return dict(row)


async def _load_section_integrity(session, document_id) -> list[dict[str, Any]]:
    rows = (
        await session.execute(
            text(
                "SELECT section_id, ordinal, label, is_question_section, numbers, invalid_numbers "
                "FROM document_section_integrity WHERE document_id = :id ORDER BY ordinal"
            ),
            {"id": str(document_id)},
        )
    ).mappings().all()
    return [dict(r) for r in rows]


async def test_view_reports_stored_and_complete_pages(seed) -> None:
    bundle = await seed.bundle()
    await seed.page(bundle.document, 2)
    await seed.extraction_run(bundle.document, 1, status="complete")
    await seed.session.flush()

    row = await _load_document_integrity(seed.session, bundle.document.id)
    assert row["stored_pages"] == 2
    assert sorted(row["page_numbers"]) == [1, 2]
    assert row["complete_pages"] == 1


async def test_view_counts_only_complete_extraction_runs(seed) -> None:
    bundle = await seed.bundle()
    await seed.extraction_run(bundle.document, 1, status="failed")
    await seed.session.flush()

    row = await _load_document_integrity(seed.session, bundle.document.id)
    assert row["complete_pages"] == 0


async def test_view_deduplicates_complete_pages(seed) -> None:
    """同一页两条 complete 的识题记录（重试后成功）只算一次完成页。"""
    bundle = await seed.bundle()
    await seed.extraction_run(bundle.document, 1, status="complete", attempt=1)
    await seed.extraction_run(bundle.document, 1, status="complete", attempt=2)
    await seed.session.flush()

    row = await _load_document_integrity(seed.session, bundle.document.id)
    assert row["complete_pages"] == 1


async def test_view_splits_numbers_by_section(seed) -> None:
    bundle = await seed.bundle()
    section_2 = await seed.section(bundle.document, ordinal=1, label="第二节")
    await seed.question(bundle.document, bundle.section, "1")
    await seed.question(bundle.document, bundle.section, "2")
    await seed.question(bundle.document, section_2, "1")
    await seed.session.flush()

    sections = await _load_section_integrity(seed.session, bundle.document.id)
    by_label = {s["label"]: s for s in sections}
    assert sorted(by_label["default"]["numbers"]) == [1, 2]
    assert sorted(by_label["第二节"]["numbers"]) == [1]


async def test_view_classifies_invalid_numbers(seed) -> None:
    bundle = await seed.bundle()
    await seed.question(bundle.document, bundle.section, "01")  # 非法：前导零
    await seed.question(bundle.document, bundle.section, "1")
    await seed.session.flush()

    sections = await _load_section_integrity(seed.session, bundle.document.id)
    (section,) = sections
    assert section["invalid_numbers"] == ["01"]
    assert section["numbers"] == [1]


async def test_repository_loads_integrity_matching_pure_model(seed) -> None:
    """视图查出来的形状能直接喂给纯函数，不需要额外转换——这就是分层的意义所在。"""
    bundle = await seed.bundle()
    await seed.question(bundle.document, bundle.section, "1")
    await seed.question(bundle.document, bundle.section, "3")  # 缺 2，warning 不阻断
    await seed.extraction_run(bundle.document, 1, status="complete")
    await seed.session.flush()

    doc_row = await _load_document_integrity(seed.session, bundle.document.id)
    section_rows = await _load_section_integrity(seed.session, bundle.document.id)

    integrity = DocumentIntegrity(
        document_id=bundle.document.id,
        tenant_id=bundle.tenant.id,
        page_count=doc_row["page_count"],
        stored_page_numbers=tuple(doc_row["page_numbers"] or ()),
        complete_page_numbers=tuple(range(1, doc_row["complete_pages"] + 1)),
        sections=tuple(
            SectionIntegrity(
                section_id=r["section_id"],
                ordinal=r["ordinal"],
                label=r["label"],
                is_question_section=r["is_question_section"],
                numbers=tuple(sorted(r["numbers"] or ())),
                invalid_numbers=tuple(r["invalid_numbers"] or ()),
            )
            for r in section_rows
        ),
    )
    assert review_ready(integrity) is True
    gaps = section_gaps(integrity)
    assert list(gaps.values()) == [[2]]


async def test_real_2020_three_sections_all_insertable(seed) -> None:
    """决策 18 的真实数据回归：2020 答案实测题号序列 1..24,26 → 重排 1..24（缺 19）

    → 重排 1..11，构造成三个节，全部可入库（验收清单条目 9）。
    """
    bundle = await seed.bundle()
    section_1 = bundle.section
    section_2 = await seed.section(bundle.document, ordinal=1, label="第二节")
    section_3 = await seed.section(bundle.document, ordinal=2, label="第三节")

    for n in (*range(1, 25), 26):
        await seed.question(bundle.document, section_1, str(n))
    for n in range(1, 25):
        if n != 19:
            await seed.question(bundle.document, section_2, str(n))
    for n in range(1, 12):
        await seed.question(bundle.document, section_3, str(n))
    await seed.session.flush()

    sections = await _load_section_integrity(seed.session, bundle.document.id)
    by_label = {s["label"]: s for s in sections}
    assert sorted(by_label["default"]["numbers"]) == [*range(1, 25), 26]
    assert sorted(by_label["第二节"]["numbers"]) == [n for n in range(1, 25) if n != 19]
    assert sorted(by_label["第三节"]["numbers"]) == list(range(1, 12))
