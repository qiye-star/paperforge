"""``GET /platform/health``：运营端系统健康聚合（阶段 14 B5，docs/rebuild/14 §2.5）。

各项检查并发执行、各自 3 秒超时，单项失败只让该项 ``down``，响应始终 200。总状态：数据库
``down`` → ``down``（整站不可用）；否则任一项非 ``ok`` → ``degraded``；全 ``ok`` → ``ok``。
Redis 与对象存储经依赖注入，测试用假对象覆盖。
"""

from __future__ import annotations

import asyncio
from functools import partial
from typing import Annotated

from fastapi import APIRouter, Depends

from jianti_adapters.admin import health as checks
from jianti_api.deps import health_redis, require_ops, storage
from jianti_api.platform_health_schemas import (
    HealthCheckOut,
    ModelHealthItemOut,
    ModelsHealthOut,
    PlatformHealthChecksOut,
    PlatformHealthOut,
)
from jianti_core.time import now
from jianti_domains.ports import StoragePort

router = APIRouter(prefix="/platform", tags=["platform"], dependencies=[Depends(require_ops)])


def _out(result: checks.CheckResult) -> HealthCheckOut:
    return HealthCheckOut(
        status=result.status,
        detail=result.detail,
        latency_ms=result.latency_ms,
        metrics=dict(result.metrics),
    )


def _models_out(result: checks.CheckResult) -> ModelsHealthOut:
    base = _out(result)
    return ModelsHealthOut(
        **base.model_dump(),
        items=[ModelHealthItemOut.model_validate(dict(item)) for item in result.items],
    )


@router.get(
    "/health",
    response_model=PlatformHealthOut,
    status_code=200,
    operation_id="getPlatformHealth",
    summary="系统健康聚合",
)
async def get_platform_health(
    redis: Annotated[checks.HealthRedis, Depends(health_redis)],
    store: Annotated[StoragePort, Depends(storage)],
) -> PlatformHealthOut:
    results = await asyncio.gather(
        checks.run_check("database", checks.check_database),
        checks.run_check("redis", partial(checks.check_redis, redis)),
        checks.run_check("storage", partial(checks.check_storage, store)),
        checks.run_check("queue", partial(checks.check_queue, redis)),
        checks.run_check("failedJobs", checks.check_failed_jobs),
        checks.run_check("disk", checks.check_disk),
        checks.run_check("models", checks.check_models),
    )
    database, redis_r, storage_r, queue_r, failed_r, disk_r, models_r = results
    if database.status == "down":
        overall = "down"
    elif any(r.status != "ok" for r in results):
        overall = "degraded"
    else:
        overall = "ok"
    return PlatformHealthOut(
        status=overall,
        checked_at=now(),
        checks=PlatformHealthChecksOut(
            database=_out(database),
            redis=_out(redis_r),
            storage=_out(storage_r),
            queue=_out(queue_r),
            failed_jobs=_out(failed_r),
            disk=_out(disk_r),
            models=_models_out(models_r),
        ),
    )
