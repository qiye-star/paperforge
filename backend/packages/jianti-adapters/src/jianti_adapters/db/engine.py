"""进程级的 AsyncEngine 单例。

一个进程（API 或 worker）只需要一个引擎实例；重复创建会重复建立连接池。见
docs/rebuild/04 §2 的 R3 笔记：``json_serializer`` 传自定义序列化器，让保序 JSON
列（db/types.py 的 ORDERED_JSON）写入时和变式内容哈希用的
``json.dumps(ensure_ascii=False, separators=(",", ":"))`` 保持一致——否则默认
序列化器 ``ensure_ascii=True`` 会把中文字符全存成 ``\\uXXXX`` 转义序列。
"""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Any

from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from jianti_core.config import settings


def _dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


@lru_cache(maxsize=1)
def get_engine() -> AsyncEngine:
    """惰性单例——第一次调用时才真正建连接池，之后每次返回同一个实例。"""
    return create_async_engine(
        settings.database_url,
        json_serializer=_dumps,
        json_deserializer=json.loads,
        pool_pre_ping=True,
    )
