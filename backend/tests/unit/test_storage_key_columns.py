"""遍历 ``Base.metadata``，断言每一个名字以 ``_key``/``_keys`` 结尾的列都被显式分类进

对象回收（06 §4.6，``jianti_adapters.admin.gc_objects``）的引用集或诱饵集，二选一，
绝不能两边都不在——否则新加一列的人不会意识到自己刚刚创造了一个能让 GC 误删活对象、
或者漏删孤儿对象的分类空白。照 ``test_tenant_coverage.py`` 遍历 metadata 的同一个模式。

放在 unit/：只读 ``Base.metadata``，断网可跑。
"""

from __future__ import annotations

import re

import jianti_adapters.db.models  # noqa: F401 -- 必须 import 才能让 40 张表注册进 metadata
from jianti_adapters.admin.gc_objects import NON_STORAGE_KEY_COLUMNS, REFERENCED_KEY_SOURCES
from jianti_adapters.db.base import Base

_KEY_COLUMN_SUFFIX = re.compile(r"_keys?$")


def _all_key_suffixed_columns() -> set[str]:
    """``表名.列名`` 形式，覆盖全部 40 张表里名字以 ``_key``/``_keys`` 结尾的列。"""
    found: set[str] = set()
    for table_name, table in Base.metadata.tables.items():
        for column_name in table.columns.keys():
            if _KEY_COLUMN_SUFFIX.search(column_name):
                found.add(f"{table_name}.{column_name}")
    return found


def test_every_key_suffixed_column_is_classified_exactly_once() -> None:
    referenced = {f"{source.table_name}.{source.column_name}" for source in REFERENCED_KEY_SOURCES}
    decoys = NON_STORAGE_KEY_COLUMNS

    both = referenced & decoys
    assert both == set(), f"同时出现在引用集和诱饵集的列（自相矛盾）: {both}"

    all_columns = _all_key_suffixed_columns()
    classified = referenced | decoys
    unclassified = all_columns - classified
    assert unclassified == set(), f"未分类的 _key(s) 列（新加的列忘了归类）: {unclassified}"

    stale = classified - all_columns
    assert stale == set(), f"分类列表里引用了已经不存在的列（模型改名/删除后没同步清单）: {stale}"


def test_referenced_key_sources_cover_the_six_known_storage_columns() -> None:
    """这不是重复造轮子——这条测试钉住"确实是这 6 个列"这个具体断言（10e 加了 ``material_assets``），

    上一条测试只保证"分类完整"，不保证分类分对了地方；把已知的存储 key 硬编码在这里，
    任何一个被错误移进诱饵集都会在这里先被抓到。
    """
    expected = {
        "documents.original_key",
        "pages.storage_key",
        "question_assets.source_key",
        "question_assets.crop_key",
        "material_assets.storage_key",
        "submission_answers.image_keys",
    }
    actual = {f"{source.table_name}.{source.column_name}" for source in REFERENCED_KEY_SOURCES}
    assert actual == expected


def test_non_storage_key_columns_are_the_known_decoys() -> None:
    expected = {
        "question_assets.option_key",
        "variation_runs.idempotency_key",
        "extraction_runs.idempotency_key",
        "grading_runs.idempotency_key",
        "submission_answers.choice_keys",
        "paper_templates.preset_key",
        "document_images.image_key",
        "documents.name_key",
    }
    assert NON_STORAGE_KEY_COLUMNS == expected
