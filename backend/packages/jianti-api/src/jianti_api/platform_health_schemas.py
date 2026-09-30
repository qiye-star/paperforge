"""``GET /platform/health`` 的响应模型（阶段 14 B5）。"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import Field

from jianti_api.schemas import CamelModel

HealthStatus = Literal["ok", "degraded", "down"]


class HealthCheckOut(CamelModel):
    """单项检查结果。``detail`` 只有固定短语，不含连接串/主机名/异常原文。"""

    status: HealthStatus
    detail: str | None = None
    latency_ms: int | None = None
    metrics: dict[str, int | float | bool | str | None] = Field(default_factory=dict)


class ModelHealthItemOut(CamelModel):
    id: UUID
    display_name: str
    model: str
    last_test_status: str | None
    last_tested_at: datetime | None
    stale: bool


class ModelsHealthOut(HealthCheckOut):
    items: list[ModelHealthItemOut] = Field(default_factory=list)


class PlatformHealthChecksOut(CamelModel):
    database: HealthCheckOut
    redis: HealthCheckOut
    storage: HealthCheckOut
    queue: HealthCheckOut
    failed_jobs: HealthCheckOut
    disk: HealthCheckOut
    models: ModelsHealthOut


class PlatformHealthOut(CamelModel):
    status: HealthStatus
    checked_at: datetime
    checks: PlatformHealthChecksOut
