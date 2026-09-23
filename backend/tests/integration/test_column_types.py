"""R4 的数据库侧验证：每个时间列在真实 PostgreSQL 里确实是 timestamptz，

不是"模型声明对了但迁移生成的列类型不对"。tests/unit/test_timestamp_columns.py
验证的是 Python 侧的类型声明，这里验证的是数据库侧的实际落地——两条都要，
因为它们各自能抓住的错误不同（见 docs/rebuild/04 §5）。
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import text


async def test_all_timestamp_columns_are_timestamptz(catalog_conn) -> None:
    rows = (
        await catalog_conn.execute(
            text(
                """
                SELECT table_name, column_name, data_type
                  FROM information_schema.columns
                 WHERE table_schema = 'public'
                   AND (column_name LIKE '%\\_at' ESCAPE '\\' OR column_name = 'reset_at')
                """
            )
        )
    ).all()
    assert rows, "没查到任何 *_at 列，检查迁移是否已应用"
    wrong = [
        (r.table_name, r.column_name, r.data_type)
        for r in rows
        if r.data_type != "timestamp with time zone"
    ]
    assert wrong == [], f"不是 timestamptz 的时间列: {wrong}"


async def test_no_text_column_named_like_a_timestamp(catalog_conn) -> None:
    """R4 的真正回归点：抓"名字像时间戳但类型是 text/varchar"的新列——

    这正是旧系统把时间存成 ISO 字符串、靠字典序比较的那个模式。
    """
    rows = (
        await catalog_conn.execute(
            text(
                """
                SELECT table_name, column_name, data_type
                  FROM information_schema.columns
                 WHERE table_schema = 'public'
                   AND (column_name LIKE '%\\_at' ESCAPE '\\' OR column_name = 'reset_at')
                   AND data_type IN ('text', 'character varying')
                """
            )
        )
    ).all()
    assert rows == []


async def test_json_columns_use_expected_variant(catalog_conn) -> None:
    """questions.options / question_extraction_variants.payload /

    variation_candidates.content_json 必须是保序的 PG ``json``（R3），
    其余 *_json 风格的列可以是 jsonb。这里只断言前三者确实是 json，不是 jsonb。
    """
    ordered_columns = [
        ("questions", "options"),
        ("question_extraction_variants", "payload"),
        ("variation_candidates", "content_json"),
    ]
    for table_name, column_name in ordered_columns:
        row = (
            await catalog_conn.execute(
                text(
                    "SELECT data_type FROM information_schema.columns "
                    "WHERE table_schema='public' AND table_name=:t AND column_name=:c"
                ),
                {"t": table_name, "c": column_name},
            )
        ).one()
        assert row.data_type == "json", f"{table_name}.{column_name} 应为保序的 json，实际是 {row.data_type}"


async def test_id_columns_are_uuid_not_text(catalog_conn) -> None:
    rows = (
        await catalog_conn.execute(
            text(
                """
                SELECT table_name, data_type
                  FROM information_schema.columns
                 WHERE table_schema = 'public' AND column_name = 'id'
                """
            )
        )
    ).all()
    assert rows, "没查到任何 id 列"
    wrong = [(r.table_name, r.data_type) for r in rows if r.data_type != "uuid"]
    assert wrong == [], f"id 列不是 uuid 类型的表: {wrong}"


async def test_timestamptz_roundtrip_preserves_tzinfo(seed) -> None:
    """R4 真正的失败形态：列类型对了，但模型侧的 DateTime() 漏了 timezone=True，

    Python 读回来的 datetime 悄悄变成 naive，后续比较就静默出错。写一个已知的
    带时区时间，读回来断言 tzinfo 仍在且时刻相等。
    """
    bundle = await seed.bundle()
    known = datetime(2026, 6, 1, 8, 30, 0, tzinfo=UTC)
    bundle.document.source_removed_at = known
    await seed.session.flush()
    await seed.session.refresh(bundle.document)

    assert bundle.document.source_removed_at is not None
    assert bundle.document.source_removed_at.tzinfo is not None
    assert bundle.document.source_removed_at == known
