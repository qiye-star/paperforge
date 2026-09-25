"""空闲超时的黄金测试。07 §2.1：**空闲超时不是总超时**——持续吐 token 的 5 分钟流

不该被杀；静默 90 秒以上的流该抛 ``stream_idle_timeout``。

不注入时钟（``asyncio.wait_for`` 读的是事件循环时钟，伪造它要换掉整个 loop），而是
注入**预算**、测**不变式**：总时长可以远大于空闲预算，只要没有任何一个间隔超过预算。
用缩小 1800 倍的数值（``idle=0.05`` 代表真实的 ``90``）在毫秒级验证同一条命题，
再用一条独立断言锁死生产环境真实用的常量值。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

import pytest

from jianti_adapters.models.sse import iter_deltas_with_idle_timeout
from jianti_core.errors import StreamIdleTimeoutError
from jianti_domains.model_calls import STREAM_IDLE_TIMEOUT_SECONDS
from jianti_domains.ports import ModelDelta


async def _drip(count: int, gap: float, *, kind: str = "text") -> AsyncIterator[ModelDelta]:
    for i in range(count):
        await asyncio.sleep(gap)
        yield ModelDelta(text=f"t{i}") if kind == "text" else ModelDelta(thinking=f"th{i}")


async def test_a_long_but_continuously_active_stream_is_never_killed() -> None:
    """"5 分钟持续吐 token 不被杀"这条验收的语义是：总时长可以远大于 idle 预算，只要

    没有任何一个间隔超过预算。这里用 idle=0.3 跑 20 帧 × 0.02 秒间隔——单帧间隔只占预算
    的 1/15，在有负载的机器上也留足抖动余量（早先用 2 倍余量写过这条测试，在整仓一起跑
    时被其他测试抢占调度导致单次间隔超时，真实失败过一次——**不是** timeout 语义错，
    是余量不够，故加大到 15 倍）。总耗时约 0.4 秒，是 idle 预算的一倍多，跑完不抛。
    同一个不变式在 idle=90 时就是"30 分钟、每 6 秒一帧"，数值缩放 300 倍，证明的命题
    一模一样。
    """
    deltas = [d async for d in iter_deltas_with_idle_timeout(_drip(20, 0.02), idle_seconds=0.3)]
    assert len(deltas) == 20
    assert [d.text for d in deltas] == [f"t{i}" for i in range(20)]


async def test_one_silent_gap_longer_than_the_budget_raises() -> None:
    with pytest.raises(StreamIdleTimeoutError) as caught:
        async for _ in iter_deltas_with_idle_timeout(_drip(2, 0.2), idle_seconds=0.05):
            pass
    assert caught.value.code == "stream_idle_timeout"
    assert caught.value.retryable is True


async def test_a_thinking_only_stream_also_resets_the_timer() -> None:
    """07 §2.1 点名的那一条：``thinking`` 增量也算活动。一个只吐推理、一个字都还没写的

    模型不该在预算内被判死——实测长题推理超过 90 秒是常态。
    """
    deltas = [
        d async for d in iter_deltas_with_idle_timeout(_drip(20, 0.02, kind="thinking"), idle_seconds=0.3)
    ]
    assert len(deltas) == 20
    assert all(d.thinking is not None for d in deltas)


async def test_an_empty_stream_completes_without_yielding_or_raising() -> None:
    async def _empty() -> AsyncIterator[ModelDelta]:
        return
        yield  # pragma: no cover -- 让这是一个生成器函数，永不执行

    deltas = [d async for d in iter_deltas_with_idle_timeout(_empty(), idle_seconds=0.05)]
    assert deltas == []


async def test_idle_timeout_fires_immediately_if_the_very_first_delta_never_arrives() -> None:
    async def _never() -> AsyncIterator[ModelDelta]:
        await asyncio.sleep(1.0)
        yield ModelDelta(text="too late")  # pragma: no cover

    with pytest.raises(StreamIdleTimeoutError):
        async for _ in iter_deltas_with_idle_timeout(_never(), idle_seconds=0.05):
            pass


def test_the_production_budget_is_still_ninety_seconds() -> None:
    """上面几条都跑在缩放后的数值上，所以必须单独锁一次真实常量——否则有人把 90

    改成 9，缩放测试全绿也发现不了。``backend/tests/CLAUDE.md``：关键数值必须与旧实现一致。
    """
    assert STREAM_IDLE_TIMEOUT_SECONDS == 90.0
