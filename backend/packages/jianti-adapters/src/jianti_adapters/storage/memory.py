"""``InMemoryStorage`` —— ``StoragePort`` 的测试替身，**唯一的假实现**。

06 §4.3 要求"不装 MinIO 也能跑单测"（文档原话是 ``LocalStorage``），这里用内存字典达成同一个
目标，且不做磁盘版：一个真正有用的磁盘后端仍然需要一条 FastAPI 流式路由把字节发给浏览器，
那正是 06 存在的理由要删除的东西；内存版在这台 Windows 机器上还顺带避开了临时目录与文件锁
的抖动。MinIO 是这台机器上的常驻宿主服务（见 ``deploy/CLAUDE.md``），不存在"开发机没有
MinIO"的场景需要一个真磁盘后端来兜底。
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlencode
from uuid import UUID, uuid4

from jianti_core.time import now
from jianti_domains.ports import ObjectStat, PresignedUpload
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS, PRESIGN_PUT_TTL_SECONDS, Bucket


@dataclass(frozen=True, slots=True)
class _StoredObject:
    data: bytes
    content_type: str
    last_modified: datetime


class InMemoryStorage:
    """``clock`` 可注入——06 §4.6 GC 的 24 小时宽限期靠它做确定性单测：真实 MinIO 的

    ``last_modified`` 没法回拨，"宽限期算术"这部分证明只能在这里做，集成测试那边只能证明
    "孤儿检测"本身（``grace_hours=0``），两者分工见 ``tests/unit/test_gc_plan.py`` 的说明。
    """

    def __init__(
        self,
        *,
        clock: Callable[[], datetime] = now,
        public_endpoint: str = "http://memory.invalid",
    ) -> None:
        self._clock = clock
        self._public_endpoint = public_endpoint
        self._objects: dict[tuple[Bucket, str], _StoredObject] = {}

    async def presigned_upload(
        self,
        key: str,
        *,
        bucket: Bucket,
        content_type: str,
        max_bytes: int,
        tenant_id: UUID,
        expires: int = PRESIGN_PUT_TTL_SECONDS,
    ) -> PresignedUpload:
        """模拟真实 MinIO 预签名 POST 的形状（``url`` + ``fields``），但不做任何真实签名。

        测试里"模拟浏览器上传"就是直接调 ``await store.put_bytes(...)``——票据本身不需要
        真的能被 POST 到任何地方。
        """
        url = f"{self._public_endpoint}/{bucket.value}"
        fields = {"key": key, "Content-Type": content_type, "x-amz-meta-tenant-id": str(tenant_id)}
        return PresignedUpload(
            method="POST", url=url, fields=fields, key=key, expires_at=self._clock(), max_bytes=max_bytes
        )

    async def presigned_get(
        self,
        key: str,
        *,
        bucket: Bucket,
        expires: int = PRESIGN_GET_TTL_SECONDS,
        download_name: str | None = None,
        content_type: str | None = None,
    ) -> str:
        # ``expires`` 进查询串（真实 MinIO 会把它编进 SigV4 签名的 ``X-Amz-Expires``，这里没有
        # 真实签名可编——但调用方（docs/plan/12 Task 6）需要能断言"这批题图确实是按 600 秒签的、
        # 不是默认的 300"，签出的 URL 里必须能看到这个数字）。
        params: dict[str, str] = {"key": key, "expires": str(expires)}
        if download_name is not None:
            params["download"] = download_name
        if content_type is not None:
            params["contentType"] = content_type
        return f"{self._public_endpoint}/{bucket.value}?{urlencode(params)}"

    async def stat(self, key: str, *, bucket: Bucket) -> ObjectStat | None:
        stored = self._objects.get((bucket, key))
        if stored is None:
            return None
        return _to_object_stat(key, stored)

    async def get_bytes(
        self,
        key: str,
        *,
        bucket: Bucket,
        max_bytes: int,
        offset: int = 0,
        length: int | None = None,
    ) -> bytes:
        stored = self._objects.get((bucket, key))
        if stored is None:
            raise FileNotFoundError(key)
        end = None if length is None else offset + length
        return stored.data[offset:end]

    async def put_bytes(self, key: str, data: bytes, *, bucket: Bucket, content_type: str) -> ObjectStat:
        stored = _StoredObject(data=data, content_type=content_type, last_modified=self._clock())
        self._objects[(bucket, key)] = stored
        return _to_object_stat(key, stored)

    async def delete(self, key: str, *, bucket: Bucket) -> None:
        self._objects.pop((bucket, key), None)

    async def delete_many(self, keys: Sequence[str], *, bucket: Bucket) -> Sequence[str]:
        for key in keys:
            self._objects.pop((bucket, key), None)
        return ()

    async def list_objects(self, *, bucket: Bucket, prefix: str = "") -> AsyncIterator[ObjectStat]:
        matches = sorted(
            (key, stored)
            for (obj_bucket, key), stored in self._objects.items()
            if obj_bucket == bucket and key.startswith(prefix)
        )
        for key, stored in matches:
            yield _to_object_stat(key, stored)

    # ── 测试专用的内省辅助，不属于 StoragePort 契约 ──────────────

    def raw_objects(self) -> Mapping[tuple[Bucket, str], bytes]:
        """仅供测试直接检查"这个 key 是否还在"，不经过 ``stat()`` 的公开契约。"""
        return {key: stored.data for key, stored in self._objects.items()}


def _to_object_stat(key: str, stored: _StoredObject) -> ObjectStat:
    return ObjectStat(
        key=key,
        size=len(stored.data),
        content_type=stored.content_type,
        etag=uuid4().hex,
        last_modified=stored.last_modified,
    )
