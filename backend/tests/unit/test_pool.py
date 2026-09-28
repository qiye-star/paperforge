"""``jianti_adapters/queue/pool.py::clear_stale_dispatch_keys`` 的断网单测。

docs/rebuild/08，stage 08 T17 fix round 1 finding 1。

只测"没有任何孤儿键时调用是安全的 no-op"这条最小契约——真正验证它对着真实 Redis
删掉了孤儿键、以及清理前后一次真实 ``enqueue_job()`` 调用行为的变化，属于
``tests/integration/test_dispatch.py``（需要真实 Redis 复现 docker kill 留下的
状态，断网测不出这件事）。这里用一个只实现 ``.delete()`` 的最小假客户端（同
``tests/unit/test_progress_events.py::_FakeRedisClient`` 一个理由：``pool.py`` 把
``clear_stale_dispatch_keys`` 的 redis 参数声明成一个只要求 ``delete()`` 的
Protocol，不是具体的 ``ArqRedis`` 类，断网假客户端因此能在类型检查下合法传入）。
"""

from __future__ import annotations

import asyncio
from uuid import uuid4

import pytest

import jianti_adapters.queue.pool as pool_module
from jianti_adapters.queue.pool import clear_stale_dispatch_keys


class _FakeRedisNoKeys:
    """``.delete()`` 永远返回 0（真实 Redis 对不存在的 key 就是这个返回值）——

    不实际存储任何数据，只记录调用方传了哪些 key 名字，供断言用。
    """

    def __init__(self) -> None:
        self.deleted_keys: tuple[str, ...] | None = None

    async def delete(self, *names: str) -> int:
        self.deleted_keys = names
        return 0


async def test_clear_stale_dispatch_keys_is_a_safe_noop_when_keys_do_not_exist() -> None:
    """不预先 ``exists()`` 判断——``redis.delete()`` 对不存在的 key 本身就是安全的

    no-op（见 ``clear_stale_dispatch_keys`` docstring），这里断言这条调用不抛异常，
    且确实按 arq 真实的三个 key 前缀（``arq:job:``/``arq:in-progress:``/
    ``arq:result:``）拼出了 ``extract:<document_id>`` 这个 job id。
    """
    document_id = uuid4()
    fake = _FakeRedisNoKeys()

    await clear_stale_dispatch_keys(fake, document_id)  # 不抛异常就是通过

    assert fake.deleted_keys == (
        f"arq:job:extract:{document_id}",
        f"arq:in-progress:extract:{document_id}",
        f"arq:result:extract:{document_id}",
    )


async def test_clear_stale_dispatch_keys_is_idempotent() -> None:
    """连续调用两次（比如同一个 document_id 恰好在相邻两跳都被 `reap_job_leases`

    报出来，理论上不该发生，但调用方不应该因此假设"最多调一次"）必须都干净返回，
    不能因为第一次已经清空而在第二次抛任何异常。
    """
    document_id = uuid4()
    fake = _FakeRedisNoKeys()

    await clear_stale_dispatch_keys(fake, document_id)
    await clear_stale_dispatch_keys(fake, document_id)  # 第二次同样是 no-op


__all__: list[str] = []


# ── get_task_queue()：惰性单例的双重检查锁定（终审复核 deferred minor 12）──


async def test_get_task_queue_creates_exactly_one_pool_under_concurrent_first_access(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``get_task_queue()`` 此前是裸的 ``if _pool is None: _pool = await create_pool(...)``。

    ``await`` 是一个真实的让出点：两个并发的首次调用可以都在判断处看到 ``None``、都进去
    各建一份连接池，其中一份从此没有任何引用、也永远不会被关闭。``jianti_api.deps.
    progress_bus()`` 对着完全相同的危害早就写好了双重检查锁定，这里照搬。

    假的 ``create_pool`` 里那一次 ``asyncio.sleep(0)`` 就是"真实连接 Redis 需要 await"
    的最小复现——没有锁的话它足以让第二个调用者也跑进创建分支（去掉 pool.py 里的锁再跑
    这条测试，``created`` 会是 2）。
    """
    monkeypatch.setattr(pool_module, "_pool", None)
    # 每个测试用一把全新的锁，避免跨测试共享一把锁带来的隐式耦合。
    monkeypatch.setattr(pool_module, "_pool_lock", asyncio.Lock())
    created = 0

    async def _fake_create_pool(*_args: object, **_kwargs: object) -> object:
        nonlocal created
        created += 1
        await asyncio.sleep(0)  # 真实 create_pool 的 await 让出点
        return object()

    monkeypatch.setattr(pool_module, "create_pool", _fake_create_pool)

    queues = await asyncio.gather(*(pool_module.get_task_queue() for _ in range(8)))

    assert created == 1
    # 8 个 ArqTaskQueue 实例是廉价包装（每次调用都新建一个），但它们必须共享同一个连接池。
    pools = {id(q._pool) for q in queues}
    assert len(pools) == 1
    assert pool_module._pool is not None


# ── docs/plan/13 R5/R6：通用 enqueue_signal 与批改队列的信号 ──────────────


class _FakeArqRedis:
    """只实现 ``enqueue_job``：记下调用参数，按 ``_job_id`` 去重。

    arq 的真实行为：同 id 的信号已在队列里时返回 None。
    """

    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
        self._seen: set[object] = set()

    async def enqueue_job(self, function: str, *args: object, **kwargs: object) -> object | None:
        self.calls.append((function, args, kwargs))
        job_id = kwargs.get("_job_id")
        if job_id in self._seen:
            return None
        self._seen.add(job_id)
        return object()


async def test_enqueue_signal_forwards_everything_and_reports_dedup_as_false() -> None:
    from datetime import timedelta

    fake = _FakeArqRedis()

    first = await pool_module.enqueue_signal(
        fake,  # type: ignore[arg-type]
        queue_name="q:test",
        function="do_it",
        job_id="do:1",
        args=("1",),
        delay_seconds=0.0,
        expires_seconds=42,
    )
    second = await pool_module.enqueue_signal(
        fake,  # type: ignore[arg-type]
        queue_name="q:test",
        function="do_it",
        job_id="do:1",
        args=("1",),
        delay_seconds=3.0,
        expires_seconds=42,
    )

    assert (first, second) == (True, False)
    function, args, kwargs = fake.calls[0]
    assert (function, args) == ("do_it", ("1",))
    assert kwargs == {
        "_job_id": "do:1",
        "_queue_name": "q:test",
        "_defer_by": None,  # 0 → 不延迟
        "_expires": timedelta(seconds=42),
    }
    assert fake.calls[1][2]["_defer_by"] == 3.0


async def test_enqueue_grading_signal_shape() -> None:
    """R6：队列 ``jianti:grade``、任务 ``grade_submission``、job id ``grade:{run_id}``。

    TTL = 批改租约 × 4。
    """
    from datetime import timedelta

    from jianti_core.config import settings

    fake = _FakeArqRedis()
    run_id = uuid4()

    assert await pool_module.enqueue_grading_signal(fake, run_id) is True  # type: ignore[arg-type]

    function, args, kwargs = fake.calls[0]
    assert pool_module.GRADING_QUEUE_NAME == "jianti:grade"
    assert (function, args) == ("grade_submission", (str(run_id),))
    assert kwargs["_job_id"] == f"grade:{run_id}"
    assert kwargs["_queue_name"] == "jianti:grade"
    assert kwargs["_defer_by"] is None
    assert pool_module.GRADING_SIGNAL_EXPIRES_SECONDS == settings.grading_lease_seconds * 4
    assert kwargs["_expires"] == timedelta(seconds=pool_module.GRADING_SIGNAL_EXPIRES_SECONDS)


async def test_enqueue_extraction_signal_shape_is_unchanged() -> None:
    """``enqueue_extraction_signal`` 改成薄包装之后，08 的信号形状一个字段都不变。

    仍返回 arq 的 Job 或 None。
    """
    from datetime import timedelta

    fake = _FakeArqRedis()
    document_id = uuid4()

    job = await pool_module.enqueue_extraction_signal(fake, document_id)  # type: ignore[arg-type]
    again = await pool_module.enqueue_extraction_signal(fake, document_id)  # type: ignore[arg-type]

    assert job is not None
    assert again is None
    function, args, kwargs = fake.calls[0]
    assert (function, args) == ("extract_document", (str(document_id),))
    assert kwargs == {
        "_job_id": f"extract:{document_id}",
        "_queue_name": "jianti:extract",
        "_defer_by": None,
        "_expires": timedelta(seconds=pool_module.DISPATCH_SIGNAL_EXPIRES_SECONDS),
    }


async def test_arq_task_queue_enqueue_grading_delegates_to_the_grading_signal() -> None:
    fake = _FakeArqRedis()
    queue = pool_module.ArqTaskQueue(fake)  # type: ignore[arg-type]
    run_id = uuid4()

    assert await queue.enqueue_grading(tenant_id=uuid4(), run_id=run_id) is True
    assert await queue.enqueue_grading(tenant_id=uuid4(), run_id=run_id) is False
    assert fake.calls[0][2]["_queue_name"] == "jianti:grade"
