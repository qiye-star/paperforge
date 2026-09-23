"""选择 ``StoragePort`` 实现。生产/开发都用 ``MinioStorage``——没有 ``STORAGE_BACKEND``

这类环境变量供切换：测试用 ``app.dependency_overrides[storage]`` 覆盖成
``InMemoryStorage()``（跟现有 ``get_session`` 的覆盖方式一致），一个只有测试用得到的
环境变量在 ``deploy/CLAUDE.md`` 坑#5 的 1:1 规则下还得进 ``.env.example``，在真正跑起来的
容器里就是一个活雷——谁不小心传错了值，生产环境悄悄切到内存后端，数据在进程重启后消失。
"""

from __future__ import annotations

from functools import lru_cache

from jianti_adapters.storage.config import load_s3_config
from jianti_adapters.storage.minio_storage import MinioStorage
from jianti_domains.ports import StoragePort


@lru_cache(maxsize=1)
def get_storage() -> StoragePort:
    return MinioStorage(load_s3_config())
