"""``InMemoryStorage`` 自身的行为：put/get/stat/delete 往返、``list_objects`` 前缀过滤、

注入 ``clock`` 让宽限期相关的场景可确定性测试。
"""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.storage_keys import Bucket


async def test_stat_returns_none_for_missing_object() -> None:
    store = InMemoryStorage()
    assert await store.stat("documents/x/original/source.pdf", bucket=Bucket.DOCUMENTS) is None


async def test_put_then_stat_reports_correct_size_and_content_type() -> None:
    store = InMemoryStorage()
    data = b"%PDF-1.4 fake pdf bytes"
    await store.put_bytes(
        "documents/x/original/source.pdf", data, bucket=Bucket.DOCUMENTS, content_type="application/pdf"
    )

    stat = await store.stat("documents/x/original/source.pdf", bucket=Bucket.DOCUMENTS)
    assert stat is not None
    assert stat.size == len(data)
    assert stat.content_type == "application/pdf"


async def test_get_bytes_returns_full_content_by_default() -> None:
    store = InMemoryStorage()
    data = b"0123456789"
    await store.put_bytes("k", data, bucket=Bucket.UPLOADS, content_type="image/jpeg")
    assert await store.get_bytes("k", bucket=Bucket.UPLOADS, max_bytes=100) == data


async def test_get_bytes_respects_offset_and_length() -> None:
    """校验图片头只需要读一小段，不需要把整张图读进内存——这是这个参数存在的理由。"""
    store = InMemoryStorage()
    data = b"0123456789"
    await store.put_bytes("k", data, bucket=Bucket.UPLOADS, content_type="image/jpeg")
    assert await store.get_bytes("k", bucket=Bucket.UPLOADS, max_bytes=100, offset=2, length=3) == b"234"


async def test_get_bytes_missing_object_raises() -> None:
    store = InMemoryStorage()
    with pytest.raises(FileNotFoundError):
        await store.get_bytes("missing", bucket=Bucket.DOCUMENTS, max_bytes=100)


async def test_delete_is_idempotent() -> None:
    store = InMemoryStorage()
    await store.put_bytes("k", b"x", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    await store.delete("k", bucket=Bucket.DOCUMENTS)
    await store.delete("k", bucket=Bucket.DOCUMENTS)  # 第二次删除不应该抛
    assert await store.stat("k", bucket=Bucket.DOCUMENTS) is None


async def test_delete_many_returns_no_failures_for_in_memory_backend() -> None:
    store = InMemoryStorage()
    await store.put_bytes("a", b"1", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    await store.put_bytes("b", b"2", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    failures = await store.delete_many(["a", "b", "c-does-not-exist"], bucket=Bucket.DOCUMENTS)
    assert failures == ()
    assert await store.stat("a", bucket=Bucket.DOCUMENTS) is None
    assert await store.stat("b", bucket=Bucket.DOCUMENTS) is None


async def test_buckets_are_isolated_from_each_other() -> None:
    store = InMemoryStorage()
    await store.put_bytes("k", b"documents-version", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    assert await store.stat("k", bucket=Bucket.UPLOADS) is None


async def test_list_objects_filters_by_bucket_and_prefix() -> None:
    store = InMemoryStorage()
    await store.put_bytes(
        "documents/a/pages/0001.jpg", b"1", bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
    )
    await store.put_bytes(
        "documents/a/pages/0002.jpg", b"2", bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
    )
    await store.put_bytes(
        "documents/b/pages/0001.jpg", b"3", bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
    )
    await store.put_bytes("submissions/x/1.jpg", b"4", bucket=Bucket.UPLOADS, content_type="image/jpeg")

    keys = [obj.key async for obj in store.list_objects(bucket=Bucket.DOCUMENTS, prefix="documents/a/")]
    assert keys == ["documents/a/pages/0001.jpg", "documents/a/pages/0002.jpg"]


async def test_list_objects_on_empty_bucket_yields_nothing() -> None:
    store = InMemoryStorage()
    keys = [obj.key async for obj in store.list_objects(bucket=Bucket.PUBLIC)]
    assert keys == []


async def test_injected_clock_controls_last_modified() -> None:
    fixed = datetime(2024, 1, 1, tzinfo=UTC)
    store = InMemoryStorage(clock=lambda: fixed)
    stat = await store.put_bytes("k", b"x", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    assert stat.last_modified == fixed


async def test_presigned_upload_carries_tenant_id_in_fields() -> None:
    store = InMemoryStorage()
    tenant_id = uuid4()
    ticket = await store.presigned_upload(
        "k", bucket=Bucket.DOCUMENTS, content_type="image/jpeg", max_bytes=1024, tenant_id=tenant_id
    )
    assert ticket.method == "POST"
    assert ticket.fields["x-amz-meta-tenant-id"] == str(tenant_id)
    assert ticket.key == "k"


async def test_presigned_get_url_contains_the_key() -> None:
    store = InMemoryStorage()
    url = await store.presigned_get("documents/a/original/source.pdf", bucket=Bucket.DOCUMENTS)
    assert "documents%2Fa%2Foriginal%2Fsource.pdf" in url or "documents/a/original/source.pdf" in url
