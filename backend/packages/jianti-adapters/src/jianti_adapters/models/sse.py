"""空闲超时：包住"取下一个增量"这个 await，而不是"取下一个字节"。07 §2.1——

**全文最重要的一条：这是空闲超时，不是总超时。** 收到任意 delta（含 thinking）就重置计时器；
一个跑了 10 分钟但持续吐 token 的请求不会被杀，一个 90 秒没动静的请求会被判定
``stream_idle_timeout``。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

from jianti_core.errors import StreamIdleTimeoutError
from jianti_domains.ports import ModelDelta


async def iter_deltas_with_idle_timeout(
    deltas: AsyncIterator[ModelDelta], idle_seconds: float
) -> AsyncIterator[ModelDelta]:
    """把每次"取下一帧 ``ModelDelta``"的 await 包进 ``asyncio.wait_for``。

    参数是 ``AsyncIterator[ModelDelta]`` 而不是 ``httpx.Response``/``bytes``，有两个
    后果，都是想要的：

    1. **可测**：``tests/unit`` 里传一个手写的异步生成器就能测，不需要 respx、不需要
       构造一个假的 ``httpx.Response``。
    2. **语义正确**：计时在**帧**这一层重置，不是字节。按字节重置的话，一个每 10 秒吐
       一帧心跳注释（``: ping``）的死流会永远活着——而心跳注释帧恰恰是兼容网关最常见的
       行为（07 §2.2 原话："网关经常插入心跳注释帧"）。旧实现的计时器同样只在
       ``textDelta``/``thinkingDelta`` 上重置；字节读取本身发生在内层生成器里、被同一个
       ``wait_for`` 覆盖，所以"卡在 socket 上"也一样会被判超时，没有漏网。

    对端主动断开连接（``httpx.RemoteProtocolError``/``ReadError`` 等）不在这个函数的
    职责范围内——那些异常会原样从 ``anext()`` 冒泡出去，由外层
    ``jianti_adapters.models.gateway`` 捕获并抛 ``StreamAbortedError``（07 §2.1 的
    ``idleTimedOut`` 标志位在新实现里就是"抛的是哪个异常类型"，不是事后读一个 bool）。
    """
    iterator = deltas.__aiter__()
    while True:
        try:
            delta = await asyncio.wait_for(anext(iterator), timeout=idle_seconds)
        except StopAsyncIteration:
            return
        except TimeoutError as exc:
            raise StreamIdleTimeoutError() from exc
        yield delta
