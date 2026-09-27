"""``MinioStorage`` —— ``StoragePort`` 的真实实现，用 MinIO 7.x 的同步 SDK。

## 两个 client，不是一个

SigV4 签 ``Host`` 头，**不能对内网 endpoint 签名后字符串替换主机**——预签名 URL 必须直接对
着 ``S3_PUBLIC_ENDPOINT``（浏览器能解析）签，服务端到服务端的 stat/get/put/delete/list
必须走 ``S3_ENDPOINT``（容器内是 ``host.docker.internal``，浏览器访问不到）。这是
``deploy/CLAUDE.md`` 坑#1"两个变量不要合并"背后的具体机制。

## 并发规则：一条不变式，两个例外

`asyncio.to_thread` 包住**所有**触碰 ``self._ops``/``self._presign`` 的调用，唯二例外是
``presigned_upload``/``presigned_get``——传了 ``region=`` 之后 minio SDK 的预签名计算是纯
HMAC，零网络 IO（``_get_region()`` 命中 ``self._base_url.region`` 分支直接返回，不发
``GetBucketLocation`` 请求），开线程只是纯开销。``/papers/{id}/print-data`` 一次要签
~40 个裁剪图 URL，这个区分省下 40 次线程调度。

不自建线程池：调用量是每次上传一次 ``stat()``，自建池多一个需要管理生命周期的对象，
``asyncio.to_thread`` 的默认有界池已经够用。
"""

from __future__ import annotations

import asyncio
import io
from collections.abc import AsyncIterator, Iterator, Sequence
from datetime import UTC, timedelta
from urllib.parse import quote
from uuid import UUID

from minio import Minio
from minio.datatypes import Object, PostPolicy
from minio.deleteobjects import DeleteObject
from minio.error import S3Error

from jianti_adapters.storage.config import S3Config
from jianti_core.errors import JiantiError
from jianti_core.time import now
from jianti_domains.ports import ObjectStat, PresignedUpload
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS, PRESIGN_PUT_TTL_SECONDS, Bucket

#: 一批拉多少个对象再让出事件循环——GC 扫一个几十万对象的桶时，这个数字决定"内存里同时
#: held 的对象数"与"线程调度次数"之间的取舍；1000 与 S3 ListObjectsV2 单页上限对齐。
_LIST_BATCH_SIZE = 1000


class MinioStorage:
    def __init__(self, config: S3Config) -> None:
        self._config = config
        self._ops = Minio(
            config.internal_host,
            access_key=config.access_key,
            secret_key=config.secret_key,
            secure=config.internal_secure,
            region=config.region,
        )
        self._presign = Minio(
            config.public_host,
            access_key=config.access_key,
            secret_key=config.secret_key,
            secure=config.public_secure,
            region=config.region,
        )

    def _bucket_name(self, bucket: Bucket) -> str:
        return self._config.bucket_names[bucket]

    def _public_base_url(self, bucket_name: str) -> str:
        scheme = "https" if self._config.public_secure else "http"
        return f"{scheme}://{self._config.public_host}/{bucket_name}"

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
        """预签名 **POST**（``PostPolicy``），不是预签名 PUT——见 ``jianti_domains.ports.

        PresignedUpload`` docstring：PUT 的 URL 没有办法在服务端强制体积上限，浏览器可以
        对着它传任意大小，只能事后靠 ``stat()`` 拒绝+删除，而对象已经在桶里躺过 GC 的
        24 小时宽限期了。POST 的 policy 在 MinIO 收到超限请求的那一刻就直接拒绝。

        ``Content-Type`` 与 ``x-amz-meta-tenant-id`` 都签进策略的 equals 条件——浏览器
        没法在实际 POST 时篡改这两个值，"这个对象属于哪个租户"因此有了一个独立于业务
        数据库、无法伪造的证据（对 GC 取证与未来审计有用）。
        """
        bucket_name = self._bucket_name(bucket)
        expires_at = now() + timedelta(seconds=expires)
        policy = PostPolicy(bucket_name, expires_at)
        policy.add_equals_condition("key", key)
        policy.add_equals_condition("Content-Type", content_type)
        policy.add_equals_condition("x-amz-meta-tenant-id", str(tenant_id))
        policy.add_content_length_range_condition(0, max_bytes)
        try:
            signature_fields = await asyncio.to_thread(self._presign.presigned_post_policy, policy)
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc
        # minio-py 只返回签名字段（不像 boto3 的 generate_presigned_post 会把 equals 条件的值
        # 一并放进 fields）。缺了这三个表单字段 MinIO 直接 400 MalformedPOSTRequest。
        fields = {
            "key": key,
            "Content-Type": content_type,
            "x-amz-meta-tenant-id": str(tenant_id),
            **signature_fields,
        }
        return PresignedUpload(
            method="POST",
            url=self._public_base_url(bucket_name),
            fields=fields,
            key=key,
            expires_at=expires_at,
            max_bytes=max_bytes,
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
        bucket_name = self._bucket_name(bucket)
        if bucket is Bucket.PUBLIC:
            # 公开桶不需要签名——`deploy/scripts/init-minio.sh` 已经把它设为 `mc anonymous
            # set download`，直链本身就能打开，签名反而会让浏览器多带一堆查询参数。
            return f"{self._public_base_url(bucket_name)}/{key}"

        response_headers: dict[str, str | list[str] | tuple[str]] = {}
        if content_type is not None:
            # 把响应的 Content-Type 钉死成确认上传时校验过的类型——旧系统
            # contentTypeForKey() 的忠实移植，顺带堵死"存 text/html 当图片"的存储型 XSS。
            response_headers["response-content-type"] = content_type
        if download_name is not None:
            # RFC 5987 filename*=UTF-8''...：文件名可能是中文（原卷展示名）。
            response_headers["response-content-disposition"] = (
                f"attachment; filename*=UTF-8''{quote(download_name)}"
            )
        try:
            return await asyncio.to_thread(
                self._presign.get_presigned_url,
                "GET",
                bucket_name,
                key,
                expires=timedelta(seconds=expires),
                response_headers=response_headers or None,
            )
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc

    async def stat(self, key: str, *, bucket: Bucket) -> ObjectStat | None:
        bucket_name = self._bucket_name(bucket)
        try:
            obj = await asyncio.to_thread(self._ops.stat_object, bucket_name, key)
        except S3Error as exc:
            if exc.code in {"NoSuchKey", "NoSuchBucket"}:
                return None
            raise _wrap_s3_error(exc) from exc
        return _to_object_stat(key, obj)

    async def get_bytes(
        self,
        key: str,
        *,
        bucket: Bucket,
        max_bytes: int,
        offset: int = 0,
        length: int | None = None,
    ) -> bytes:
        """``length`` 未指定时仍然按 ``max_bytes`` 截断读取——这个参数是真实的安全上限，

        不是"默认值"，调用方（比如没传 length 的场景）不会意外把一个 100MB 的对象整个读进内存。
        """
        bucket_name = self._bucket_name(bucket)
        effective_length = length if length is not None else max_bytes
        try:
            response = await asyncio.to_thread(
                self._ops.get_object, bucket_name, key, offset=offset, length=effective_length
            )
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc
        try:
            return await asyncio.to_thread(response.read)
        finally:
            response.close()
            response.release_conn()

    async def put_bytes(self, key: str, data: bytes, *, bucket: Bucket, content_type: str) -> ObjectStat:
        bucket_name = self._bucket_name(bucket)
        try:
            result = await asyncio.to_thread(
                self._ops.put_object,
                bucket_name,
                key,
                io.BytesIO(data),
                length=len(data),
                content_type=content_type,
            )
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc
        return ObjectStat(
            key=key, size=len(data), content_type=content_type, etag=result.etag or "", last_modified=now()
        )

    async def delete(self, key: str, *, bucket: Bucket) -> None:
        bucket_name = self._bucket_name(bucket)
        try:
            await asyncio.to_thread(self._ops.remove_object, bucket_name, key)
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc

    async def delete_many(self, keys: Sequence[str], *, bucket: Bucket) -> Sequence[str]:
        """返回删除**失败**的 key——``remove_objects`` 是逐对象报错的生成器，不是

        "全部成功"或"整体抛异常"两个极端，调用方（比如文档批量删除）需要知道哪几个失败了。
        """
        bucket_name = self._bucket_name(bucket)
        objects = [DeleteObject(k) for k in keys]

        def _run() -> list[str]:
            errors = self._ops.remove_objects(bucket_name, objects)
            return [error.name for error in errors if error.name is not None]

        try:
            return await asyncio.to_thread(_run)
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc

    async def list_objects(self, *, bucket: Bucket, prefix: str = "") -> AsyncIterator[ObjectStat]:
        """按 ``_LIST_BATCH_SIZE`` 一批拉取，绝不把整个桶读进内存——06 §4.6 的对象回收

        （mark-sweep GC）要在这上面做归并走查，内存必须保持平坦。
        """
        bucket_name = self._bucket_name(bucket)
        try:
            sync_iterator: Iterator[Object] = await asyncio.to_thread(
                self._ops.list_objects, bucket_name, prefix=prefix, recursive=True
            )
        except S3Error as exc:
            raise _wrap_s3_error(exc) from exc

        while True:
            try:
                batch = await asyncio.to_thread(_take, sync_iterator, _LIST_BATCH_SIZE)
            except S3Error as exc:
                raise _wrap_s3_error(exc) from exc
            if not batch:
                return
            for obj in batch:
                if obj.object_name is not None:
                    yield _to_object_stat(obj.object_name, obj)
            if len(batch) < _LIST_BATCH_SIZE:
                return


def _take(iterator: Iterator[Object], count: int) -> list[Object]:
    result: list[Object] = []
    for _ in range(count):
        try:
            result.append(next(iterator))
        except StopIteration:
            break
    return result


def _to_object_stat(key: str, obj: Object) -> ObjectStat:
    last_modified = obj.last_modified
    if last_modified is not None and last_modified.tzinfo is None:
        last_modified = last_modified.replace(tzinfo=UTC)
    return ObjectStat(
        key=key,
        size=obj.size or 0,
        content_type=obj.content_type,
        etag=obj.etag or "",
        last_modified=last_modified or now(),
    )


def _wrap_s3_error(exc: S3Error) -> JiantiError:
    """绝不让裸 ``S3Error`` 到达异常处理器——它的 ``str()`` 里含桶名、endpoint、request id，

    这些细节不该出现在给客户端的响应里。已知的"对象不存在"情况在各方法自己的 ``try``
    里提前处理成 ``None``/正常返回，能落到这里的都是真正意外的存储后端故障，映射成
    通用 500，S3 的错误码放进 ``extra`` 供服务端日志排查。
    """
    return JiantiError("对象存储操作失败", s3_code=exc.code)
