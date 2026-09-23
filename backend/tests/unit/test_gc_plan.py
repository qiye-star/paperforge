"""``jianti_adapters.admin.gc_objects`` —— 归并走查 + 安全栏，全部用桩生成器测，

不碰真实 session/MinIO（``plan_from_streams`` 正是为此拆出来的纯逻辑入口）。
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta

import pytest

from jianti_adapters.admin.gc_objects import GcPlan, apply_gc_plan, plan_from_streams
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.ports import ObjectStat
from jianti_domains.storage_keys import Bucket

_NOW = datetime(2024, 6, 1, tzinfo=UTC)


def _stat(key: str, *, age_hours: float = 0.0) -> ObjectStat:
    return ObjectStat(
        key=key,
        size=100,
        content_type="image/jpeg",
        etag="etag",
        last_modified=_NOW - timedelta(hours=age_hours),
    )


async def _refs(*keys: str) -> AsyncIterator[str]:
    for key in sorted(keys):
        yield key


async def _objs(*stats: ObjectStat) -> AsyncIterator[ObjectStat]:
    for stat in sorted(stats, key=lambda s: s.key):
        yield stat


def _clock() -> datetime:
    return _NOW


async def test_object_not_in_referenced_set_is_an_orphan() -> None:
    plan = await plan_from_streams(
        referenced=_refs("a"),
        objects=_objs(_stat("a", age_hours=100), _stat("b", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert [o.key for o in plan.orphans] == ["b"]
    assert plan.aborted_reason is None
    assert plan.scanned == 2
    assert plan.referenced == 1


async def test_object_shared_by_two_references_survives() -> None:
    """``xobjects/`` 场景的核心断言：一个对象只要还被任意一行引用，就不是孤儿——

    这里模拟"两个 question_assets 行的 source_key 都指向同一个对象"，只要引用集里
    出现这个 key（不管出现几次），归并判定就该判它存活。
    """
    plan = await plan_from_streams(
        referenced=_refs("shared", "shared"),  # 两行引用同一个 key
        objects=_objs(_stat("shared", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert plan.orphans == []


async def test_object_still_referenced_after_deleting_one_referencing_row() -> None:
    """验收清单原句：被多题引用的 xobjects/ 对象在删除其中一题后仍存在——

    模拟成"引用集里少了一条，但还剩一条"，对象依然不判为孤儿。
    """
    plan = await plan_from_streams(
        referenced=_refs("shared"),  # 只剩一行还引用着
        objects=_objs(_stat("shared", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert plan.orphans == []


async def test_object_younger_than_grace_period_is_skipped_not_orphaned() -> None:
    """验收清单原句：超过 24 小时未确认的上传对象被识别为孤儿——反过来，没超过的不该被判。"""
    plan = await plan_from_streams(
        referenced=_refs(),
        objects=_objs(_stat("fresh", age_hours=1)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert plan.orphans == []
    assert plan.skipped_young == 1


async def test_object_older_than_grace_period_is_orphaned() -> None:
    # referenced 非空（一个跟 "stale" 无关的 key），避免撞上安全栏 1
    # （referenced==0 且 scanned>0 时整个计划会被中止，那是另一条测试的职责）。
    plan = await plan_from_streams(
        referenced=_refs("unrelated"),
        objects=_objs(_stat("stale", age_hours=25)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert [o.key for o in plan.orphans] == ["stale"]
    assert plan.skipped_young == 0


async def test_object_exactly_at_grace_boundary_is_not_yet_orphaned() -> None:
    """边界：恰好等于宽限期的对象仍然被保护（比较是 ``>``，不是 ``>=``）。"""
    plan = await plan_from_streams(
        referenced=_refs(),
        objects=_objs(_stat("boundary", age_hours=24)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert plan.orphans == []


async def test_empty_referenced_set_with_scanned_objects_aborts() -> None:
    """安全栏 1：引用集为空但桶里有对象——像连错了库，硬中止，不生成任何删除计划。"""
    plan = await plan_from_streams(
        referenced=_refs(),
        objects=_objs(_stat("x", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert plan.aborted_reason is not None
    assert plan.orphans == []


async def test_empty_referenced_set_with_no_objects_does_not_abort() -> None:
    """空桶 + 空引用集不是异常状态（比如全新部署），不该误触发安全栏 1。"""
    plan = await plan_from_streams(
        referenced=_refs(), objects=_objs(), bucket=Bucket.DOCUMENTS, grace_hours=24, clock=_clock
    )
    assert plan.aborted_reason is None
    assert plan.orphans == []


async def test_orphan_count_over_max_delete_aborts() -> None:
    stats = [_stat(f"orphan-{i}", age_hours=100) for i in range(5)]
    plan = await plan_from_streams(
        referenced=_refs("keep"),  # 让 referenced 非空，不触发安全栏 1
        objects=_objs(*stats, _stat("keep", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
        max_delete=3,
    )
    assert plan.aborted_reason is not None
    assert plan.orphans == []


async def test_merge_walk_correct_when_referenced_exhausts_first() -> None:
    plan = await plan_from_streams(
        referenced=_refs("a"),
        objects=_objs(_stat("a", age_hours=100), _stat("z", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert [o.key for o in plan.orphans] == ["z"]


async def test_merge_walk_correct_when_objects_exhausts_first() -> None:
    plan = await plan_from_streams(
        referenced=_refs("a", "b", "c"),
        objects=_objs(_stat("a", age_hours=100)),
        bucket=Bucket.DOCUMENTS,
        grace_hours=24,
        clock=_clock,
    )
    assert plan.orphans == []


# ── apply_gc_plan ────────────────────────────────────────────


async def test_apply_gc_plan_deletes_orphans_and_returns_count() -> None:
    store = InMemoryStorage()
    await store.put_bytes("orphan", b"x", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    plan = GcPlan(
        bucket=Bucket.DOCUMENTS,
        scanned=1,
        referenced=0,
        orphans=[_stat("orphan")],
        skipped_young=0,
        aborted_reason=None,
    )
    deleted = await apply_gc_plan(store, plan)
    assert deleted == 1
    assert await store.stat("orphan", bucket=Bucket.DOCUMENTS) is None


async def test_apply_gc_plan_refuses_aborted_plan() -> None:
    store = InMemoryStorage()
    plan = GcPlan(
        bucket=Bucket.DOCUMENTS,
        scanned=1,
        referenced=0,
        orphans=[],
        skipped_young=0,
        aborted_reason="连错了库",
    )
    with pytest.raises(ValueError, match="连错了库"):
        await apply_gc_plan(store, plan)


async def test_apply_gc_plan_refuses_when_orphans_exceed_max_delete() -> None:
    store = InMemoryStorage()
    plan = GcPlan(
        bucket=Bucket.DOCUMENTS,
        scanned=5,
        referenced=0,
        orphans=[_stat(f"o{i}") for i in range(5)],
        skipped_young=0,
        aborted_reason=None,
    )
    with pytest.raises(ValueError):
        await apply_gc_plan(store, plan, max_delete=3)
