"""Alembic 环境。异步驱动（asyncpg）直连，不重写 URL、不引入第二个数据库驱动。

见 docs/rebuild/04 §4 的设计取舍：psycopg 未安装（引入等于生产镜像里多一个只为
这一条命令存在的驱动）；给驱动切换开一个环境变量的话，deploy/.env.example ↔
Settings.model_fields 的 1:1 检查也要跟着改；对 DATABASE_URL 做字符串替换
（``+asyncpg`` → ``+psycopg``）是一台静默失败机器。``greenlet`` 已经是
sqlalchemy[asyncio] 的传递依赖，``connection.run_sync()`` 不需要额外安装任何东西。
"""

import asyncio
from logging.config import fileConfig
from typing import Any

from alembic import context
from sqlalchemy import pool
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import create_async_engine

import jianti_adapters.db.models  # noqa: F401 -- 必须 import 才能注册全部 40 张表
from jianti_adapters.db.base import Base
from jianti_core.config import settings

config = context.config

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata

#: 视图由 0002 手写迁移管理（PL/pgSQL 触发器与视图，见 docs/rebuild/04 §4），
#: 不让 autogenerate 干预——它们不在 Base.metadata 上，理论上 SQLAlchemy 的 PG
#: 反射器也不会把视图当成表返回（get_table_names() 不含视图），这里显式排除
#: 是为了让意图在代码里可见，也防住未来换成物化视图后被 autogenerate 误判。
EXCLUDED_TABLES = frozenset({"document_integrity", "document_section_integrity"})


def include_object(
    obj: Any, name: str | None, type_: str, reflected: bool, compare_to: Any
) -> bool:
    if type_ == "table" and name in EXCLUDED_TABLES:
        return False
    return True


def _configure(**kwargs: Any) -> None:
    # config.get_main_option 优先——测试的 conftest 会通过
    # cfg.set_main_option("sqlalchemy.url", ...) 注入 jianti_test 库的 DSN；
    # 不设置时回退到应用配置的 settings.database_url，两边共用同一份 target_metadata
    # 与 include_object 逻辑，不会出现"测试建的表和生产建的表不一样"的偏差。
    url = config.get_main_option("sqlalchemy.url") or settings.database_url
    context.configure(
        target_metadata=target_metadata,
        include_object=include_object,
        compare_type=True,
        compare_server_default=True,
        include_schemas=False,
        url=url,
        **kwargs,
    )


def run_migrations_offline() -> None:
    """离线模式：只生成 SQL 脚本，不连接数据库。"""
    _configure(literal_binds=True, dialect_opts={"paramstyle": "named"})
    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection: Connection) -> None:
    _configure(connection=connection)
    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    url = config.get_main_option("sqlalchemy.url") or settings.database_url
    connectable = create_async_engine(url, poolclass=pool.NullPool)
    try:
        async with connectable.connect() as connection:
            await connection.run_sync(do_run_migrations)
    finally:
        await connectable.dispose()


def run_migrations_online() -> None:
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
