"""上传确认：``stat()`` + 头部读取 + ``jianti_adapters.storage.images`` 的各项断言，

失败一律先尽力删除对象再抛异常——这让对象回收（06 §4.6）只需要处理真正的进程崩溃，
不需要处理"每一次校验失败都留一个孤儿"这种量级的日常噪音。
"""

from __future__ import annotations

import logging

from jianti_adapters.storage.images import (
    ImageFacts,
    assert_alpha_requires_png,
    assert_declared_dimensions,
    assert_format_matches_declared_content_type,
    inspect_image_header,
)
from jianti_core.errors import NotAPdfError, PayloadTooLargeError, UploadNotCompletedError
from jianti_domains.ports import ObjectStat, StoragePort
from jianti_domains.storage_keys import LIMITS, PDF_MAGIC, Bucket, Purpose

logger = logging.getLogger("jianti.storage")

#: 只读文件头做校验——旧系统 sharp(bytes).metadata() 同样只解析头，见
#: jianti_adapters.storage.images.inspect_image_header 的说明。
_HEADER_READ_BYTES = 65536


async def _stat_or_conflict(storage: StoragePort, key: str, *, bucket: Bucket) -> ObjectStat:
    stat = await storage.stat(key, bucket=bucket)
    if stat is None:
        raise UploadNotCompletedError()
    return stat


async def _reject(storage: StoragePort, key: str, *, bucket: Bucket, error: Exception) -> None:
    """拒绝上传前先尽力删除对象；删除失败只记日志，不掩盖原始的校验错误。"""
    try:
        await storage.delete(key, bucket=bucket)
    except Exception:  # 清理失败不该掩盖原始的校验错误，只记日志，不 re-raise
        logger.warning("清理被拒绝的上传对象失败：%s", key, exc_info=True)
    raise error


async def confirm_uploaded_image(
    storage: StoragePort,
    key: str,
    *,
    bucket: Bucket,
    purpose: Purpose,
    declared_content_type: str,
    declared_width: int,
    declared_height: int,
) -> tuple[ObjectStat, ImageFacts]:
    """校验通过时返回 ``(对象元信息, 图片元信息)``，供调用方（比如确认页上传的路由）

    把 width/height/storage_key 写进对应的数据库行。任何一步失败都会先删除对象。
    """
    stat = await _stat_or_conflict(storage, key, bucket=bucket)

    limits = LIMITS[purpose]
    if stat.size == 0 or stat.size > limits.max_bytes:
        await _reject(storage, key, bucket=bucket, error=PayloadTooLargeError())

    head = await storage.get_bytes(
        key, bucket=bucket, max_bytes=_HEADER_READ_BYTES, length=_HEADER_READ_BYTES
    )

    try:
        facts = inspect_image_header(head)
        assert_format_matches_declared_content_type(facts, declared_content_type)
        assert_declared_dimensions(facts, declared_width, declared_height)
        if purpose is Purpose.XOBJECT:
            assert_alpha_requires_png(facts)
    except Exception as exc:
        await _reject(storage, key, bucket=bucket, error=exc)
        raise  # _reject 总是抛，这一行只是让 mypy 看懂控制流到这里不会掉下去

    return stat, facts


async def confirm_uploaded_pdf(storage: StoragePort, key: str, *, bucket: Bucket) -> ObjectStat:
    """服务端刻意不做比"文件头 5 字节是 %PDF-"更深的 PDF 解析——旧系统的既有选择，

    见 ``frontend/apps/teacher/CLAUDE.md`` 记的架构决定：服务端不解析不可信 PDF。
    """
    stat = await _stat_or_conflict(storage, key, bucket=bucket)

    limits = LIMITS[Purpose.ORIGINAL]
    if stat.size == 0 or stat.size > limits.max_bytes:
        await _reject(storage, key, bucket=bucket, error=PayloadTooLargeError())

    head = await storage.get_bytes(key, bucket=bucket, max_bytes=len(PDF_MAGIC), length=len(PDF_MAGIC))
    if head[: len(PDF_MAGIC)] != PDF_MAGIC:
        await _reject(storage, key, bucket=bucket, error=NotAPdfError())

    return stat
