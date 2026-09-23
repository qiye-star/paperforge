"""``jianti_adapters.storage.validation`` —— 用 ``InMemoryStorage`` 端到端跑

``confirm_uploaded_image``/``confirm_uploaded_pdf``：拒绝时对象确实被删除、
每种拒绝映射到正确的错误类。
"""

from __future__ import annotations

from io import BytesIO

import pytest
from PIL import Image

from jianti_adapters.storage.memory import InMemoryStorage
from jianti_adapters.storage.validation import confirm_uploaded_image, confirm_uploaded_pdf
from jianti_core.errors import (
    ImageDimensionMismatchError,
    NotAPdfError,
    PayloadTooLargeError,
    UploadNotCompletedError,
)
from jianti_domains.storage_keys import LIMITS, Purpose
from jianti_domains.storage_keys import Bucket as StorageBucket


def _png_bytes(size: tuple[int, int]) -> bytes:
    image = Image.new("RGB", size, (255, 0, 0))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


async def test_confirm_uploaded_image_happy_path_returns_stat_and_facts() -> None:
    store = InMemoryStorage()
    data = _png_bytes((800, 600))
    await store.put_bytes("k", data, bucket=StorageBucket.DOCUMENTS, content_type="image/png")

    stat, facts = await confirm_uploaded_image(
        store,
        "k",
        bucket=StorageBucket.DOCUMENTS,
        purpose=Purpose.PAGE,
        declared_content_type="image/png",
        declared_width=800,
        declared_height=600,
    )
    assert stat.size == len(data)
    assert facts.width == 800
    assert facts.height == 600


async def test_confirm_uploaded_image_object_missing_is_conflict() -> None:
    store = InMemoryStorage()
    with pytest.raises(UploadNotCompletedError):
        await confirm_uploaded_image(
            store,
            "missing-key",
            bucket=StorageBucket.DOCUMENTS,
            purpose=Purpose.PAGE,
            declared_content_type="image/png",
            declared_width=10,
            declared_height=10,
        )


async def test_confirm_uploaded_image_declared_800x600_actual_400x300_is_rejected_and_deleted() -> None:
    """验收清单原句：声明为 800x600 实际 400x300 的图被拒，且对象已从 store 消失。"""
    store = InMemoryStorage()
    await store.put_bytes(
        "k", _png_bytes((400, 300)), bucket=StorageBucket.DOCUMENTS, content_type="image/png"
    )

    with pytest.raises(ImageDimensionMismatchError):
        await confirm_uploaded_image(
            store,
            "k",
            bucket=StorageBucket.DOCUMENTS,
            purpose=Purpose.PAGE,
            declared_content_type="image/png",
            declared_width=800,
            declared_height=600,
        )
    assert await store.stat("k", bucket=StorageBucket.DOCUMENTS) is None


async def test_confirm_uploaded_image_oversize_is_rejected_and_deleted() -> None:
    store = InMemoryStorage()
    max_bytes = LIMITS[Purpose.PAGE].max_bytes
    await store.put_bytes(
        "k", b"x" * (max_bytes + 1), bucket=StorageBucket.DOCUMENTS, content_type="image/jpeg"
    )

    with pytest.raises(PayloadTooLargeError):
        await confirm_uploaded_image(
            store,
            "k",
            bucket=StorageBucket.DOCUMENTS,
            purpose=Purpose.PAGE,
            declared_content_type="image/jpeg",
            declared_width=10,
            declared_height=10,
        )
    assert await store.stat("k", bucket=StorageBucket.DOCUMENTS) is None


async def test_confirm_uploaded_image_empty_object_is_rejected() -> None:
    store = InMemoryStorage()
    await store.put_bytes("k", b"", bucket=StorageBucket.DOCUMENTS, content_type="image/jpeg")
    with pytest.raises(PayloadTooLargeError):
        await confirm_uploaded_image(
            store,
            "k",
            bucket=StorageBucket.DOCUMENTS,
            purpose=Purpose.PAGE,
            declared_content_type="image/jpeg",
            declared_width=10,
            declared_height=10,
        )


async def test_confirm_uploaded_pdf_happy_path() -> None:
    store = InMemoryStorage()
    data = b"%PDF-1.4\n...fake pdf content..."
    await store.put_bytes("k", data, bucket=StorageBucket.DOCUMENTS, content_type="application/pdf")
    stat = await confirm_uploaded_pdf(store, "k", bucket=StorageBucket.DOCUMENTS)
    assert stat.size == len(data)


async def test_confirm_uploaded_pdf_wrong_magic_bytes_is_rejected_and_deleted() -> None:
    store = InMemoryStorage()
    await store.put_bytes(
        "k", b"not a pdf at all", bucket=StorageBucket.DOCUMENTS, content_type="application/pdf"
    )
    with pytest.raises(NotAPdfError):
        await confirm_uploaded_pdf(store, "k", bucket=StorageBucket.DOCUMENTS)
    assert await store.stat("k", bucket=StorageBucket.DOCUMENTS) is None


async def test_confirm_uploaded_pdf_missing_object_is_conflict() -> None:
    store = InMemoryStorage()
    with pytest.raises(UploadNotCompletedError):
        await confirm_uploaded_pdf(store, "missing", bucket=StorageBucket.DOCUMENTS)
