"""Port 一致性靠 mypy 静态检查，这里只固定「假实现必须能赋值给 Protocol」这条形状——

``ExtractionRepositoryPort``/``ImageCropPort`` 没有标 ``runtime_checkable``，``isinstance``
用不了，静态赋值是唯一可行的检查方式（照抄 ``tests/unit/test_storage_port_conformance.py``
的写法）。剩下的几个行为冒烟测试确认 ``FakeExtractionRepository``/``FakeCropper`` 这份
「T8 单测基础设施」本身按预期工作：预置的 ``ExtractionContext`` 原样返回、写方法在配置了
``raise_lease_lost_on`` 时抛 ``LeaseLostError``。
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from jianti_core.errors import LeaseLostError
from jianti_domains.ingestion.ports import (
    ExtractionContext,
    ExtractionRepositoryPort,
    ImageCropPort,
    PercentBox,
)
from tests.unit._fake_extraction import FakeCropper, FakeExtractionRepository

_repo: ExtractionRepositoryPort = FakeExtractionRepository()
_cropper: ImageCropPort = FakeCropper()


def test_fakes_satisfy_the_ports() -> None:
    assert _repo is not None and _cropper is not None


def _context() -> ExtractionContext:
    return ExtractionContext(
        tenant_id=uuid4(),
        document_id=uuid4(),
        document_name="示例卷.pdf",
        page_count=2,
        subject="数学",
        grade="七年级",
        content_kind=None,
        created_by=None,
        profile_id=None,
        pages=(),
        sections=(),
        approved_keys=frozenset(),
        allowed_tags=(),
        text_parse_result=None,
    )


async def test_load_context_returns_the_preset_context() -> None:
    context = _context()
    repo = FakeExtractionRepository(context=context)

    assert await repo.load_context() is context
    assert repo.calls == [("load_context", {})]


async def test_load_context_without_a_preset_context_raises() -> None:
    repo = FakeExtractionRepository()

    with pytest.raises(RuntimeError):
        await repo.load_context()


async def test_find_completed_run_defaults_to_none() -> None:
    repo = FakeExtractionRepository()

    assert await repo.find_completed_run("some-key") is None
    assert repo.calls == [("find_completed_run", {"idempotency_key": "some-key"})]


async def test_write_method_raises_lease_lost_when_configured() -> None:
    repo = FakeExtractionRepository(raise_lease_lost_on={"claim"})

    with pytest.raises(LeaseLostError):
        await repo.claim()

    # 调用仍然被记录下来——租约断言失败也是「这个方法被调用过」的事实。
    assert repo.calls == [("claim", {})]


async def test_write_method_not_in_raise_set_succeeds() -> None:
    repo = FakeExtractionRepository(raise_lease_lost_on={"claim"})

    await repo.renew_lease()

    assert repo.renew_count == 1
    assert repo.calls == [("renew_lease", {})]


async def test_cropper_returns_fixed_result_and_records_calls() -> None:
    cropper = FakeCropper()
    box = PercentBox(x=1.0, y=2.0, width=10.0, height=20.0)

    result = await cropper.crop(b"fake-page-bytes", box)

    assert result is cropper.result
    assert cropper.calls == [(b"fake-page-bytes", box)]
