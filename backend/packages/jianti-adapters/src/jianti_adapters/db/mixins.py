"""复用的列混入：主键、租户隔离键、时间戳、创建者。

docs/rebuild/04 §6：「不要指望每个接口自觉写 WHERE tenant_id = ?」——TenantScoped 是
第一层保险（结构上不可能漏字段），第二层是 repository.py 的会话级默认过滤。
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import ForeignKey
from sqlalchemy.orm import Mapped, mapped_column

from jianti_core.time import now


class UUIDPrimaryKey:
    """Python 侧生成 UUID 主键（``default=uuid4``），不用 ``server_default=gen_random_uuid()``。

    好处：flush 之前 id 就已经确定，可以在同一个工作单元里预先接好外键；不依赖
    PostgreSQL 的 pgcrypto/内建 gen_random_uuid()（PG13+ 才有）；SQLite（决策 2 的
    开发期路径）同样可用；也没有 server_default 供 ``compare_server_default`` 抖动。
    """

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4, sort_order=-100)


class TenantScoped:
    """租户隔离键。docs/rebuild/01 §2.3 规则 1：每张业务表都带 tenant_id，没有例外——

    平台公共题库不是 tenant_id IS NULL，而是 tenants 表里 kind='platform' 的那一行
    （见 jianti_core.types.PLATFORM_TENANT_ID），所以这里 NOT NULL，没有可空分支。
    """

    tenant_id: Mapped[UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="RESTRICT"),
        index=True,
        nullable=False,
        sort_order=-99,
    )


class TimestampMixin:
    """created_at / updated_at 一律由应用侧的 jianti_core.time.now() 写入。

    docs/rebuild/04 §3：全系统只用一个时间源。这里刻意不用 server_default=func.now()——
    混用应用时钟与数据库时钟正是 R4 类「任务永不被领取/永远立即重试」bug 的来源。
    """

    created_at: Mapped[datetime] = mapped_column(default=now, sort_order=100)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now, sort_order=101)


class CreatedByMixin:
    """创建者。用户被删除时保留题目/文档本身，只是创建者引用置空（不是级联删除数据）。"""

    created_by: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
