"""领域向外声明的接口（Protocol）。adapters 实现它们，domains 只依赖接口不依赖实现。

由 docs/rebuild/02 第 1.4 节起草的 StoragePort / ModelPort / TaskQueuePort 等，
随 06（存储）/ 07（模型网关）/ 08（任务队列）逐步落地为完整定义。
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol
from uuid import UUID

from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS, PRESIGN_PUT_TTL_SECONDS, Bucket


@dataclass(frozen=True, slots=True)
class ObjectStat:
    key: str
    size: int
    content_type: str | None
    etag: str
    last_modified: datetime  # 带时区，UTC


@dataclass(frozen=True, slots=True)
class PresignedUpload:
    """一张浏览器上传票据。

    ``method`` 恒为 ``"POST"``——预签名 PUT 的 URL 没有任何办法限制上传体积（浏览器可以
    对着它 PUT 10GB，只能等对象落地后靠 ``stat()`` 事后拒绝+删除，而 06 §4.6 的 24 小时
    GC 宽限期意味着这些脏字节要在桶里躺一整天）。预签名 POST 的 ``PostPolicy`` 能把
    ``content-length-range``、``Content-Type``、租户元数据一起签进策略，MinIO 会在收到
    超限请求的那一刻就拒绝，不会落一个字节。留着 ``Literal["PUT", "POST"]`` 而不是收窄成
    字面量 ``"POST"``，是让这个类型在未来某个场景确实需要 PUT 时不用改形状——但
    ``jianti_adapters.storage.MinioStorage`` 现在只产出 ``"POST"``，没有第二条代码路径。
    """

    method: Literal["PUT", "POST"]
    url: str
    fields: Mapping[str, str]
    key: str
    expires_at: datetime
    max_bytes: int


class StoragePort(Protocol):
    """见 docs/rebuild/06 §4：预签名直传直读，接口只传 key 与 URL，不做 base64 内联。

    比文档 §4.3 给出的四个方法（presigned_put/presigned_get/stat/delete）多出
    ``get_bytes``/``put_bytes``/``delete_many``/``list_objects``，原因各不相同：

    - ``get_bytes``/``put_bytes``：08 阶段的 worker 要在服务端裁剪题图
      （旧系统 ``app/api/extract/route.ts::prepareAssetCrops`` 证明这一步本来就是服务端做的：
      读页图字节 → 裁剪 → 重新编码 → 落库），预签名 URL 服务不了这种"读一个对象、算一点东西、
      写另一个对象"的服务端到服务端流程。
    - ``delete_many``：批量删除返回**失败**的 key 列表而不是抛异常——MinIO 的
      ``remove_objects`` 是逐对象报错的，调用方（比如文档批量删除）需要知道哪几个失败了，
      不是"全部成功"或"整体抛异常"两个极端。
    - ``list_objects``：06 §4.6 的对象回收（mark-sweep GC）需要枚举一个桶，不能没有这个能力。
      签名是 ``def ... -> AsyncIterator``，不是 ``async def ... -> Sequence``——GC 绝不能把
      整个桶读进内存，调用方必须能 ``async for`` 增量处理。
    """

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
        """签发一张上传票据。``tenant_id`` 被签进 PostPolicy 的
        ``x-amz-meta-tenant-id`` 字段——对象自身携带一个独立、无法伪造的租户标签
        （因为它在签名覆盖范围内），对 GC 取证和未来的审计都有用。
        """
        ...

    async def presigned_get(
        self,
        key: str,
        *,
        bucket: Bucket,
        expires: int = PRESIGN_GET_TTL_SECONDS,
        download_name: str | None = None,
        content_type: str | None = None,
    ) -> str:
        """公开桶（``Bucket.PUBLIC``）短路成未签名的直链；其余桶返回一个短期预签名 URL。

        ``content_type`` 传入时固定 ``response-content-type``——旧系统
        ``contentTypeForKey()`` 的忠实移植，顺带堵死"存 text/html 当图片"的存储型 XSS：
        浏览器拿到的响应头永远是确认上传时校验过的类型，不是攻击者在上传请求里自称的类型。
        """
        ...

    async def stat(self, key: str, *, bucket: Bucket) -> ObjectStat | None:
        """对象不存在时返回 ``None``，不抛异常——"确认上传时对象还没到"是确认流程里的

        正常情况（浏览器的 POST 可能还在路上），抛异常会逼每个调用方在主路径上写 try/except。
        """
        ...

    async def get_bytes(
        self,
        key: str,
        *,
        bucket: Bucket,
        max_bytes: int,
        offset: int = 0,
        length: int | None = None,
    ) -> bytes:
        """``length`` 传小值时只读一段（校验图片头只需要 64KiB，不需要整张图）。"""
        ...

    async def put_bytes(self, key: str, data: bytes, *, bucket: Bucket, content_type: str) -> ObjectStat:
        """服务端直接写入——08 阶段 worker 落裁剪图、生成的变式题图用这个，不经过预签名。"""
        ...

    async def delete(self, key: str, *, bucket: Bucket) -> None: ...

    async def delete_many(self, keys: Sequence[str], *, bucket: Bucket) -> Sequence[str]:
        """返回删除**失败**的 key；全部成功时返回空序列。"""
        ...

    def list_objects(self, *, bucket: Bucket, prefix: str = "") -> AsyncIterator[ObjectStat]:
        """惰性枚举，供 06 §4.6 的对象回收使用——绝不把整个桶读进内存。"""
        ...


class ModelPort(Protocol):
    """见 docs/rebuild/07：三协议适配（Chat Completions / Responses / Anthropic Messages）。"""


class TaskQueuePort(Protocol):
    """见 docs/rebuild/08：arq 任务入队，租约状态机由 domains 定义、adapters 实现。"""
