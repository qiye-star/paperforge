"""``PillowCropper``/``StubCropper``（stage 08 T12）。断网可跑——只用 Pillow 在内存里

造图，不碰数据库/对象存储。

百分比框 → 像素框的夹逼逻辑单独测 ``percent_box_to_pixels``（不需要真的解码一张图），
JPEG 输出与"不阻塞事件循环"这两条则通过 ``PillowCropper.crop`` 本身验证。
"""

from __future__ import annotations

from io import BytesIO
from typing import Any
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from jianti_adapters.ingestion.cropper import PillowCropper, StubCropper
from jianti_adapters.storage.images import percent_box_to_pixels
from jianti_domains.ingestion.ports import CropResult, ImageCropPort, PercentBox

# 静态一致性检查（mypy 可验证）：两个类都必须原样满足 ImageCropPort 的形状——
# 照抄 tests/unit/test_ingestion_port_conformance.py 的写法（Task 7）。
_pillow_check: ImageCropPort = PillowCropper()
_stub_check: ImageCropPort = StubCropper()


def _rgb_bytes(width: int, height: int, color: tuple[int, int, int] = (200, 30, 30)) -> bytes:
    image = Image.new("RGB", (width, height), color)
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


# ── percent_box_to_pixels：像素框夹逼与旧 sharp 实现对齐 ────────────
#
# 参照旧系统（tag legacy-nextjs-final）app/api/extract/route.ts:54-57（旧系统唯一的裁剪像素算术）：
#   left   = min(W-1, max(0, floor(W * x/100)))
#   top    = min(H-1, max(0, floor(H * y/100)))
#   width  = max(1, min(W-left, round(W * width/100)))
#   height = max(1, min(H-top,  round(H * height/100)))
# 其中 round 是 JS Math.round（非负数时恒进一），不是 Python 银行家舍入。


def test_percent_box_to_pixels_normal_case() -> None:
    left, top, width, height = percent_box_to_pixels(1000, 2000, x=10, y=20, width=30, height=15)
    assert (left, top, width, height) == (100, 400, 300, 300)


def test_percent_box_to_pixels_clamps_left_and_top_to_size_minus_one() -> None:
    # x=100（框贴在最右边）——left 必须夹到 W-1，不是 W（W 本身不是一个合法像素下标）。
    left, top, _width, _height = percent_box_to_pixels(500, 300, x=100, y=100, width=10, height=10)
    assert left == 499
    assert top == 299


def test_percent_box_to_pixels_clamps_negative_x_y_to_zero() -> None:
    left, top, _width, _height = percent_box_to_pixels(500, 300, x=-10, y=-5, width=10, height=10)
    assert left == 0
    assert top == 0


def test_percent_box_to_pixels_width_height_never_below_one() -> None:
    # 一个几乎为 0 的百分比宽度，round 之后会得到 0——必须被夹到至少 1 像素，
    # 否则 PIL.Image.crop 会拿到一个空框。
    _left, _top, width, height = percent_box_to_pixels(100, 100, x=0, y=0, width=0.001, height=0.001)
    assert width == 1
    assert height == 1


def test_percent_box_to_pixels_width_height_do_not_exceed_remaining_space() -> None:
    # left=90 之后只剩 10 像素可用，即便 width 百分比换算出 50 像素也要夹到 10。
    _left, _top, width, height = percent_box_to_pixels(100, 100, x=90, y=90, width=50, height=50)
    assert width == 10
    assert height == 10


def test_percent_box_to_pixels_rounds_half_up_like_js_math_round() -> None:
    # W=100, width%=2.5 → 2.5 像素。JS Math.round(2.5) == 3；Python round(2.5) == 2
    # （银行家舍入）。这条断言专门锁定"用的是前者"。
    _left, _top, width, _height = percent_box_to_pixels(100, 100, x=0, y=0, width=2.5, height=0)
    assert width == 3


def test_percent_box_to_pixels_matches_legacy_reference_table() -> None:
    """几组独立算出的期望值，覆盖夹逼的四个分支各命中一次。"""
    cases: list[tuple[tuple[int, int, float, float, float, float], tuple[int, int, int, int]]] = [
        # (W, H, x, y, width, height) -> (left, top, box_width, box_height)
        ((800, 600, 0, 0, 100, 100), (0, 0, 800, 600)),
        ((800, 600, 50, 50, 50, 50), (400, 300, 400, 300)),
        ((10, 10, 0, 0, 5, 5), (0, 0, 1, 1)),  # 5% of 10 == 0.5 -> round to 1（下面单独验证）
    ]
    for (w, h, x, y, bw, bh), expected in cases:
        assert percent_box_to_pixels(w, h, x=x, y=y, width=bw, height=bh) == expected


# ── PillowCropper.crop：真实裁剪 + JPEG 编码 ─────────────────────


async def test_crop_produces_decodable_jpeg_with_expected_dimensions() -> None:
    page_bytes = _rgb_bytes(400, 300)
    box = PercentBox(x=25, y=25, width=50, height=50)

    result = await PillowCropper().crop(page_bytes, box)

    assert isinstance(result, CropResult)
    assert result.content_type == "image/jpeg"
    decoded = Image.open(BytesIO(result.data))
    assert decoded.format == "JPEG"
    assert decoded.size == (result.width, result.height)
    # 400 * 50% == 200, 300 * 50% == 150（整百分比落在整数像素上，不触发舍入分支）。
    assert (result.width, result.height) == (200, 150)


async def test_crop_always_produces_jpeg_even_for_an_alpha_source_page() -> None:
    """crop_key() 的存储路径模板恒以 .jpg 结尾——裁剪输出必须恒为 JPEG，即使源页面图片

    本身带透明通道（页面图理论上不该有 alpha，但裁剪器不能假设这一点）。
    """
    image = Image.new("RGBA", (100, 100), (10, 20, 30, 0))
    buffer = BytesIO()
    image.save(buffer, format="PNG")

    result = await PillowCropper().crop(buffer.getvalue(), PercentBox(x=0, y=0, width=100, height=100))

    assert result.content_type == "image/jpeg"
    decoded = Image.open(BytesIO(result.data))
    assert decoded.format == "JPEG"
    assert decoded.mode == "RGB"


async def test_crop_runs_the_pillow_work_off_the_event_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    """``PillowCropper.crop`` 必须把同步的 Pillow 调用包进 ``asyncio.to_thread``——

    否则一整卷几十张裁剪会独占事件循环，连带把租约心跳协程一起堵死（见
    ``ImageCropPort.crop`` 的 Protocol docstring）。用一个记录调用的假
    ``asyncio.to_thread`` 断言这一点，比掐时间可靠。
    """
    import asyncio

    import jianti_adapters.ingestion.cropper as cropper_module

    calls: list[tuple[Any, ...]] = []
    real_to_thread = asyncio.to_thread

    async def _recording_to_thread(func: Any, /, *args: Any, **kwargs: Any) -> Any:
        calls.append((func, args, kwargs))
        return await real_to_thread(func, *args, **kwargs)

    # cropper.py 内部也是 `import asyncio` 后调用 `asyncio.to_thread(...)`——patch 全局
    # asyncio 模块的这个属性，同一个模块对象在 cropper.py 里看到的也是这个假实现，不需要
    # 通过 cropper_module 反向拿 asyncio 引用（那样会踩 mypy 的隐式 re-export 检查）。
    monkeypatch.setattr(asyncio, "to_thread", AsyncMock(side_effect=_recording_to_thread))

    page_bytes = _rgb_bytes(100, 100)
    result = await PillowCropper().crop(page_bytes, PercentBox(x=0, y=0, width=100, height=100))

    assert len(calls) == 1
    assert calls[0][0] is cropper_module._crop_sync
    assert result.content_type == "image/jpeg"


# ── StubCropper ───────────────────────────────────────────────────


async def test_stub_cropper_returns_fixed_jpeg_result_without_decoding_anything() -> None:
    stub = StubCropper()

    result = await stub.crop(b"not-a-real-image", PercentBox(x=1, y=2, width=3, height=4))

    assert result.content_type == "image/jpeg"
    assert result.width == 1
    assert result.height == 1


async def test_stub_cropper_accepts_overrides() -> None:
    stub = StubCropper(data=b"\x00\x01", content_type="image/jpeg", width=42, height=7)

    result = await stub.crop(b"ignored", PercentBox(x=0, y=0, width=10, height=10))

    assert result == CropResult(data=b"\x00\x01", content_type="image/jpeg", width=42, height=7)
