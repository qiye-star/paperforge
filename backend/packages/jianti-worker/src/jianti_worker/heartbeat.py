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

## fix round 1 finding 2——心跳自身的异常绝不能盖过宿主任务体内的真实业务异常

``_beat()`` 原来只处理了"``renew_lease`` 正常返回 ``False``"这一种预期分支——如果
``session_scope()``/``renew_lease`` 本身抛出一个非预期异常（数据库连接抖动之类)，
这个异常会从后台的 ``_beat_task`` 里原样冒出来、被 asyncio 存在这个 Task 对象上。
``__aexit__`` 只用 ``contextlib.suppress(asyncio.CancelledError)`` 吞掉"正常取消"，
其余异常在 ``await self._beat_task`` 这一步会原样重新抛出——如果宿主任务体内
（``async with LeaseHeartbeat(...):`` 包住的那段代码）此时也正好在传播一个真实的
业务异常（比如 `ExtractionProtocolError`），Python 的 ``async with`` 协议会让
``__aexit__`` 抛出的这个新异常**替换**掉原本正在传播的那个,调用方最终在
`except` 里看到的是心跳自己的续租错误,不是真正应该被处理的业务异常。跟
``jianti_adapters.models.metering.record_usage_safe``/`_reconcile_success`（T8 fix
round 1 finding 1）里"绝不能让一次兜底失败打断已经在正常进行的业务路径"同一个
原则：心跳续租失败（DB 连不上之类的非预期错误)绝不该弄丢宿主任务已经产出的真实异常
——只有 ``renew_lease`` 明确返回 ``False``（租约真的丢了，这是心跳自己的本职工作)才
应该取消宿主任务。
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
            try:
                async with session_scope() as session:
                    renewed = await renew_lease(
                        session,
                        self._document_id,
                        self._worker_id,
                        now=now(),
                        lease_seconds=settings.extraction_lease_seconds,
                    )
            except Exception:
                # fix round 1 finding 2：非预期异常（DB 抖动之类，不是 renew_lease 正常
                # 返回 False 那种"租约真的丢了"）——记警告后直接进入下一拍，绝不能让它
                # 从这个后台 Task 里逃逸：__aexit__ 里 `await self._beat_task` 会把它
                # 重新抛出，替换掉此刻可能正在宿主任务体内传播的真实业务异常（见模块
                # docstring "fix round 1 finding 2" 一节）。`asyncio.CancelledError`
                # 不是 `Exception` 的子类，不会被这里吞掉——宿主任务/事件循环发起的
                # 真正取消仍然会正常传播。
                logger.warning(
                    "心跳续租时发生非预期异常，已忽略，等待下一拍：document_id=%s worker_id=%s",
                    self._document_id,
                    self._worker_id,
                    exc_info=True,
                )
                continue
            if not renewed:
                logger.warning(
                    "续租失败，取消宿主任务：document_id=%s worker_id=%s",
                    self._document_id,
                    self._worker_id,
                )
                self._host_task.cancel()
                return


__all__ = ["LeaseHeartbeat"]
