"""``LeaseHeartbeat``——周期性续租的异步上下文管理器。docs/rebuild/08，stage 08 T14。

每 ``settings.extraction_heartbeat_seconds`` 秒（默认 25,租约 90 秒)用一个独立的短
``session_scope()`` 调一次 ``jianti_adapters.queue.lease.renew_lease``。**不经过**
``SqlExtractionRepository.renew_lease()``——那个方法内部做的事完全一样（同一条
``lease.renew_lease`` SQL,同样读 ``settings.extraction_lease_seconds``),但它的
构造签名要求一个已知 tenant_id 的仓储实例,而 ``LeaseHeartbeat`` 按接口约定只接受
``document_id``/``worker_id``,没有仓储实例可用,所以直接调用底层 ``lease`` 模块——
两条路径最终执行的是同一条 SQL,不是两套不同的续租语义。

## 续租失败为什么要取消宿主任务

``renew_lease`` 返回 ``False``（租约已经被判定丢失——过期后被另一个 worker 抢走接管)
时**取消宿主任务**,不是让心跳协程自己默默退出：租约丢失必须让 `extract_document`
尽快感知到并停止写入。仅靠"下一次写库时 `assert_lease` 也会抛 `LeaseLostError`"不够
及时——`persist_question`/`write_progress` 之间可能有一段没有任何写操作的纯 CPU/IO
时间（比如裁剪一张大图),心跳协程主动 `.cancel()` 宿主任务能让停止发生得更快,减少
继续对一个已经不再属于自己的租约窗口做无意义工作的时间。
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from types import TracebackType
from typing import Any
from uuid import UUID

from jianti_adapters.db.session import session_scope
from jianti_adapters.queue.lease import renew_lease
from jianti_core.config import settings
from jianti_core.time import now

logger = logging.getLogger("jianti.worker")


class LeaseHeartbeat:
    """Async context manager：进入时启动一个后台心跳协程,退出时取消并等待它结束。"""

    def __init__(self, *, document_id: UUID, worker_id: str, host_task: asyncio.Task[Any]) -> None:
        self._document_id = document_id
        self._worker_id = worker_id
        self._host_task = host_task
        self._beat_task: asyncio.Task[None] | None = None

    async def __aenter__(self) -> LeaseHeartbeat:
        self._beat_task = asyncio.create_task(self._beat())
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        if self._beat_task is not None:
            self._beat_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._beat_task

    async def _beat(self) -> None:
        interval = settings.extraction_heartbeat_seconds
        while True:
            await asyncio.sleep(interval)
            async with session_scope() as session:
                renewed = await renew_lease(
                    session,
                    self._document_id,
                    self._worker_id,
                    now=now(),
                    lease_seconds=settings.extraction_lease_seconds,
                )
            if not renewed:
                logger.warning(
                    "续租失败，取消宿主任务：document_id=%s worker_id=%s",
                    self._document_id,
                    self._worker_id,
                )
                self._host_task.cancel()
                return


__all__ = ["LeaseHeartbeat"]
