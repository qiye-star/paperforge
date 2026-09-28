"""``/queue/grading``：租户批改队列总览与恢复（docs/plan/13 R6/R20，Task 6c）。

批改台顶部的琥珀提示读 ``getGradingQueue``：租户连续 ``grading_circuit_threshold``（3）次批改运行失败后，
``tenant_settings.grading_paused`` 被置位、本租户的批改队列停住（识题不受影响，R6）；
教师检查模型配置后点「恢复」
（``resumeGradingQueue``）。恢复只清暂停标记与连续失败计数，不重排运行——暂停期间运行一直停在
queued / retry_wait，下一跳分发就能领走；已经 failed 的留给教师逐份「重新自动给分」（R7）。

权限 ``Action.SUBMISSION_GRADE``：只有教师（◐），学校管理员不能批改（○），学生不行——都是 404。
暂停是租户级的，``paused``/``pauseReason`` 与「恢复」对本租户任何一位教师都一样；
三个计数只数**自己任教班级**的
提交（全局约束：教师端所有提交查询都带任教班级约束），没有任教班级时全是 0。
``queued`` 含 ``retry_wait``（都在等下一次执行），``running`` 是正在批的，``failed`` 是等教师处理的。
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.teaching import GradingRun, Submission
from jianti_adapters.queue.grading_maintenance import resume_grading
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.deps import get_session, require
from jianti_api.schemas import CamelModel
from jianti_core.types import TenantContext
from jianti_domains.enums import ExtractionRunStatus
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/queue/grading", tags=["grading"])

GraderCtx = Annotated[TenantContext, Depends(require(Action.SUBMISSION_GRADE))]


class GradingQueueOut(CamelModel):
    """批改队列总览。``pause_reason`` 是教师可见的跳闸文案（不写「AI」）。"""

    paused: bool
    pause_reason: str | None
    queued: int
    running: int
    failed: int


_WAITING = (ExtractionRunStatus.QUEUED, ExtractionRunStatus.RETRY_WAIT)


async def _overview(session: AsyncSession, ctx: TenantContext) -> GradingQueueOut:
    settings_row = await session.get(TenantSettings, ctx.tenant_id)
    class_ids = await taught_class_ids(session, ctx)
    counts: dict[ExtractionRunStatus, int] = {}
    if class_ids:
        rows = await session.execute(
            select(GradingRun.status, func.count())
            .join(Submission, Submission.id == GradingRun.submission_id)
            .where(GradingRun.tenant_id == ctx.tenant_id, Submission.class_id.in_(class_ids))
            .group_by(GradingRun.status)
        )
        counts = {ExtractionRunStatus(status): count for status, count in rows.all()}
    return GradingQueueOut(
        paused=bool(settings_row.grading_paused) if settings_row is not None else False,
        pause_reason=settings_row.grading_pause_reason if settings_row is not None else None,
        queued=sum(counts.get(status, 0) for status in _WAITING),
        running=counts.get(ExtractionRunStatus.RUNNING, 0),
        failed=counts.get(ExtractionRunStatus.FAILED, 0),
    )


@router.get("", response_model=GradingQueueOut, operation_id="getGradingQueue", summary="批改队列总览")
async def get_grading_queue(
    ctx: GraderCtx, session: Annotated[AsyncSession, Depends(get_session)]
) -> GradingQueueOut:
    """暂停状态（租户级）+ 自己任教班级的排队 / 进行中 / 失败计数。"""
    return await _overview(session, ctx)


@router.post(
    "/resume", response_model=GradingQueueOut, operation_id="resumeGradingQueue", summary="恢复批改队列"
)
async def resume_grading_queue(
    ctx: GraderCtx, session: Annotated[AsyncSession, Depends(get_session)]
) -> GradingQueueOut:
    """清掉本租户的批改暂停与连续失败计数；没暂停时是无害的 no-op。不重排运行（模块 docstring）。"""
    await resume_grading(session, tenant_id=ctx.tenant_id)
    return await _overview(session, ctx)
