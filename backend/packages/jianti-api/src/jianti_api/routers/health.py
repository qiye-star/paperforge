"""``/healthz``：无需认证，只返回状态，不泄露实例信息（jianti-api/CLAUDE.md 的路由分组约定）。

从 ``jianti_api.main`` 挪过来——06 的硬规则「每个端点必须写全 response_model/operation_id」
适用于这两个端点自己：它们此前既没有 ``response_model`` 也没有 ``operation_id``，会在
``tests/api/test_openapi_contract.py`` 里被抓出来。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator

from fastapi import APIRouter
from sse_starlette import EventSourceResponse, ServerSentEvent

from jianti_api.schemas import CamelModel
from jianti_core.config import settings
from jianti_core.time import now

router = APIRouter(tags=["health"])


class HealthOut(CamelModel):
    status: str
    env: str


@router.get("/healthz", response_model=HealthOut, operation_id="getHealth", summary="健康检查")
async def get_health() -> HealthOut:
    return HealthOut(status="ok", env=settings.environment)


async def _healthz_ticks(count: int = 10, interval: float = 1.0) -> AsyncIterator[ServerSentEvent]:
    for i in range(count):
        # 只给 data，不给 event/id：带上那两个字段会让每条事件变成 4 行
        # （event: / data: / 空行），验收命令 `curl -N ... | head -3` 会在
        # 第一条事件还没吐完就退出，反而证明不了"逐条到达"。只给 data 时
        # 每条事件恰好 2 行，head -3 必须等到第二条事件（约 1 秒后）才会
        # 收到足够的行数退出，这才是这条验收想验证的东西。
        yield ServerSentEvent(data=f"tick {i} {now().isoformat()}")
        await asyncio.sleep(interval)


@router.get(
    "/healthz/stream",
    operation_id="streamHealth",
    summary="健康检查 SSE 探针",
    responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}},
)
async def stream_health() -> EventSourceResponse:
    """验收端点：``curl -N http://localhost/api/healthz/stream | head -3``
    必须在几秒内逐条吐出，而不是攒够了一次性吐光——那意味着 nginx 把 SSE
    响应缓冲住了（应验证 `proxy_buffering off` 生效）。

    有界（10 条）而不是无限流：忘了接 head 的人不会把终端挂死。
    08 阶段的真实识题进度推送是另一套（基于任务状态），不要在这里扩展。
    """
    return EventSourceResponse(_healthz_ticks())
