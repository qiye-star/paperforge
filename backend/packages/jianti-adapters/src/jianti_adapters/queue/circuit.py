"""识题熔断与手动暂停/恢复的适配层：读/写 ``tenant_settings``，把纯数学判断

（``jianti_domains.ingestion.retry.record_failure``/``circuit_message``）接到数据库
上。docs/rebuild/08 §4，stage 08 T11。

## 与 ``jianti_domains.ingestion.retry`` 的分工

``record_failure(streak, threshold=...) -> (新 streak, 是否应该熔断)`` 与
``circuit_message(last_error, threshold=...)`` 是零 IO 的纯函数，已经在 Task 3 写好、测过。本模块
**不重新实现那段数学**——只负责「从哪读 streak」「读完写回哪」「熔断触发时还要归位
哪些任务」这几件全是 IO 的事。

## 为什么用 ORM（``session.get``）而不是 ``lease.py``/``maintenance.py`` 那种裸 SQL

那两个模块处理的是**批量**、**高频**、**结构已知的状态机行**（一次一批 document_jobs/
extraction_runs），裸 SQL 是为了精确控制锁与 RETURNING 形状。这里是**单个租户一行**
的读-改-写，且要用到 ``TenantSettings`` 上好几个默认值（``teacher_mode`` 等 NOT NULL
列的 Python 侧 default）——直接 ``INSERT`` 手搓这些列容易漏，照搬
``jianti_api/routers/models.py::_ensure_tenant_settings`` 的 get-or-create 写法更稳。
``session.get(TenantSettings, tenant_id, with_for_update=True)`` 拿一把行锁，语义上
对应 ``lease.py`` 里「读-改-写必须持锁」的同一条纪律，只是这里锁的是配置行不是任务行。

## 为什么暂停/恢复的批量归位不锁 ``tenant_settings``

``pause_tenant``/``record_extraction_failure`` 在改完 ``tenant_settings`` 之后调用
``maintenance.park_paused_tenants``——那条 SQL 用 ``FOR UPDATE OF j`` 显式只锁
``document_jobs``，不锁 ``tenant_settings``（见该函数 docstring）。如果反过来在锁着
``tenant_settings`` 这一行的同时又想拿 ``document_jobs`` 的锁，两个方向的加锁顺序不一致
就是经典死锁配方；现在的顺序是「先释放/降级 tenant_settings 的锁定意图（本函数这里其实
没有主动释放，是 flush 之后一路持有到事务结束，但从不反过来在持锁期间等 document_jobs
的锁），只让 document_jobs 侧的批量操作各自独立加锁」，规避了这个风险。
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models import TenantSettings
from jianti_adapters.queue.maintenance import park_paused_tenants
from jianti_core.config import settings
from jianti_domains.ingestion.retry import circuit_message, record_failure, reset_failure_streak

#: extraction_runs 一侧同样要清空到「可以立刻重新领取」的状态，与 document_jobs 一侧的
#: 语义对齐（都是「教师手动出口，不是自然到点重试」）。
_RESUME_JOB_SQL = text(
    """
    UPDATE document_jobs
       SET status = 'queued',
           attempt = 0,
           next_attempt_at = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = NULL,
           stream_phase = 'queued',
           updated_at = :now
     WHERE tenant_id = :tenant_id
       AND status = 'paused'
    RETURNING document_id
    """
)

_RESUME_RUN_SQL = text(
    """
    UPDATE extraction_runs
       SET status = 'queued',
           attempt = 0,
           next_attempt_at = NULL,
           lease_owner = NULL,
           lease_expires_at = NULL,
           error = NULL,
           error_code = NULL,
           finished_at = NULL
     WHERE tenant_id = :tenant_id
       AND status = 'paused'
    """
)


async def record_extraction_failure(
    session: AsyncSession, tenant_id: UUID, *, last_error: str, now: datetime
) -> bool:
    """记一次识题失败，返回是否触发了熔断（本次调用使租户从"未暂停"变成"已暂停"）。

    已暂停的租户提前退出，不再计数（旧系统同款语义：``if current?.paused: return``——
    一个已经暂停的队列不应该让失败计数继续往上跳，否则教师点"全部开始"清零之后，
    队列里还没处理完的历史失败又会立刻把它冲回暂停）。
    """
    row = await session.get(TenantSettings, tenant_id, with_for_update=True)
    if row is not None and row.extraction_paused:
        return False

    current_streak = row.extraction_failure_streak if row is not None else 0
    new_streak, should_pause = record_failure(current_streak, threshold=settings.extraction_circuit_threshold)

    if row is None:
        row = TenantSettings(tenant_id=tenant_id)
        session.add(row)

    row.extraction_failure_streak = new_streak
    row.updated_at = now

    if should_pause:
        row.extraction_paused = True
        # threshold 必须显式传运行时值（Ruling 2）——教师看到的"连续 N 次"必须是真正
        # 生效的那个 N。终审复核 new minor A：不传的话 circuit_message 会用领域默认值
        # 3，而上面这一行做出暂停决定用的是 settings.extraction_circuit_threshold，
        # 运营把它调成 5 时文案会静默说谎。
        row.extraction_pause_reason = circuit_message(
            last_error, threshold=settings.extraction_circuit_threshold
        )
        row.extraction_paused_at = now

    # 显式 flush，不指望调用方后续的某个 ORM 查询顺手把它带上——``session.execute(text(...))``
    # 这种裸 SQL 语句不会触发 autoflush（只有 ORM 编译过的语句才会，见
    # ``sqlalchemy.orm.session.Session._execute_internal`` 的 ``compile_state_cls`` 分支），
    # ``park_paused_tenants`` 接下来就是一条裸 SQL，不显式 flush 的话它会看着一个还没写入
    # 数据库的 ``extraction_paused``，一行都归位不了；调用方在这之后 ``session.refresh()``
    # 同理只会读到 flush 之前的旧值。
    await session.flush()

    if not should_pause:
        return False

    await park_paused_tenants(session)
    return True


async def reset_extraction_failure_streak(session: AsyncSession, tenant_id: UUID, *, now: datetime) -> None:
    """识题成功时调用。仅当当前未暂停且 streak 非零才写，避免无意义的行更新。"""
    row = await session.get(TenantSettings, tenant_id, with_for_update=True)
    if row is None or row.extraction_paused or row.extraction_failure_streak == 0:
        return
    row.extraction_failure_streak = reset_failure_streak()
    row.updated_at = now
    await session.flush()


async def pause_tenant(session: AsyncSession, tenant_id: UUID, *, reason: str, now: datetime) -> int:
    """手动暂停（"全部暂停"按钮）。设置 ``paused``/``pause_reason``/``paused_at``，

    失败计数清零（手动暂停不是熔断触发的，不该留着一个和这次暂停无关的旧 streak），
    并归位 ``queued``/``retry_wait`` 任务。返回归位的任务数。

    ``park_paused_tenants`` 是全局批量函数（一次处理"所有当前已暂停租户"的待归位任务），
    这里直接复用而不是另写一段按 tenant_id 过滤的 SQL——单租户逐个调用这两个函数（而不是
    并发对多个不同租户同时调用）时，返回值精确等于"这个租户被归位的任务数"，因为其它
    租户此刻要么没暂停（不在候选集里），要么已经暂停过且任务已经归位完（这次调用对它们
    是 0 行的空操作）。
    """
    row = await session.get(TenantSettings, tenant_id, with_for_update=True)
    if row is None:
        row = TenantSettings(tenant_id=tenant_id)
        session.add(row)
    row.extraction_paused = True
    row.extraction_pause_reason = reason
    row.extraction_paused_at = now
    row.extraction_failure_streak = 0
    row.updated_at = now
    await session.flush()
    parked = await park_paused_tenants(session)
    return len(parked)


async def resume_tenant(session: AsyncSession, tenant_id: UUID, *, now: datetime) -> int:
    """手动恢复（"全部开始"按钮）。清 ``extraction_paused``/``extraction_pause_reason``/

    ``extraction_paused_at``/``extraction_failure_streak``，把该租户 ``paused`` 状态的
    ``document_jobs`` 与 ``extraction_runs`` 都重排为 ``queued``，**``attempt`` 归零、
    ``next_attempt_at`` 清空**——这是教师从 ``MAX_ATTEMPTS`` 里逃出来的手动出口，旧系统
    同款语义（``lib/extraction-queue.ts::setExtractionQueuePaused(false)``）。

    返回值只统计 ``document_jobs`` 被重排的数量——``extraction_runs`` 是
    ``document_jobs`` 的页级明细，教师在 UI 上感知到的"任务数"是前者，后者的重排是
    随同发生的内部记账，不单独计入返回值。
    """
    row = await session.get(TenantSettings, tenant_id, with_for_update=True)
    if row is not None:
        row.extraction_paused = False
        row.extraction_pause_reason = None
        row.extraction_paused_at = None
        row.extraction_failure_streak = 0
        row.updated_at = now
        # 裸 SQL（下面两条 ``session.execute(text(...))``）不会触发 autoflush，显式 flush
        # 一下，不然它们各自的 WHERE 子句看到的还是 flush 之前的行版本（这里其实不影响
        # WHERE 谓词本身——两条语句按 tenant_id/status 过滤，不读 tenant_settings——但保持
        # "先让 ORM 的修改落地，再跑裸 SQL"这个顺序是本模块统一的纪律，不留下"这次侥幸没
        # 出问题"的例外）。
        await session.flush()

    jobs_result = await session.execute(_RESUME_JOB_SQL, {"tenant_id": tenant_id, "now": now})
    resumed_document_ids = [job_row.document_id for job_row in jobs_result]
    await session.execute(_RESUME_RUN_SQL, {"tenant_id": tenant_id})
    return len(resumed_document_ids)
