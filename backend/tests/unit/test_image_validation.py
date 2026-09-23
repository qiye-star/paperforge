"""``jianti_adapters.storage.images`` —— 纯 Pillow 逻辑，全部用 Pillow 自己生成的夹具，

仓库里不放二进制图片、不放 PDF。旧系统 ``lib/page-image.ts::validatePageImage`` 的四件事
（解码/炸弹防护、格式嗅探 vs 声明、尺寸上限、精确尺寸断言）逐条对应到这里的测试。
"""

from __future__ import annotations

from io import BytesIO

import pytest
from PIL import Image

from jianti_adapters.storage.images import (
    assert_alpha_requires_png,
    assert_declared_dimensions,
    assert_format_matches_declared_content_type,
    encode_bitmap,
    inspect_image_header,
)
from jianti_core.errors import (
    ImageAlphaRequiresPngError,
    ImageDimensionMismatchError,
    ImageFormatMismatchError,
    ImageTooLargeError,
    ImageUndecodableError,
)


def _png_bytes(
    size: tuple[int, int] = (8, 8), mode: str = "RGB", color: tuple[int, ...] = (255, 0, 0)
) -> bytes:
    image = Image.new(mode, size, color)
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _rgba_webp_bytes(size: tuple[int, int] = (8, 8)) -> bytes:
    """带透明通道但不是 PNG 的图——``assert_alpha_requires_png`` 唯一真正会拒绝的情形：

    RGBA 模式只会从 PNG/WEBP 这两种支持 alpha 的格式解出来，PNG 天然满足这条规则，
    只有 WEBP（或未来加进白名单的其他带 alpha 格式）才可能触发拒绝。
    """
    image = Image.new("RGBA", size, (255, 0, 0, 0))
    buffer = BytesIO()
    image.save(buffer, format="WEBP")
    return buffer.getvalue()


def _jpeg_bytes(size: tuple[int, int] = (8, 8), color: tuple[int, int, int] = (0, 255, 0)) -> bytes:
    image = Image.new("RGB", size, color)
    buffer = BytesIO()
    image.save(buffer, format="JPEG")
    return buffer.getvalue()


def _rgba_png_bytes(size: tuple[int, int] = (8, 8)) -> bytes:
    """全透明的 RGBA 图——用来验证"透明区未变黑"。"""
    image = Image.new("RGBA", size, (255, 0, 0, 0))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _gif_bytes(size: tuple[int, int] = (8, 8)) -> bytes:
    image = Image.new("RGB", size, (0, 0, 255))
    buffer = BytesIO()
    image.save(buffer, format="GIF")
    return buffer.getvalue()


# ── inspect_image_header ────────────────────────────────────


def test_inspect_valid_png_reports_correct_facts() -> None:
    facts = inspect_image_header(_png_bytes((10, 20)))
    assert facts.format == "PNG"
    assert facts.content_type == "image/png"
    assert facts.extension == "png"
    assert facts.width == 10
    assert facts.height == 20
    assert facts.has_alpha is False


def test_inspect_valid_jpeg_reports_correct_facts() -> None:
    facts = inspect_image_header(_jpeg_bytes((5, 7)))
    assert facts.format == "JPEG"
    assert facts.content_type == "image/jpeg"
    assert facts.extension == "jpg"


def test_inspect_rgba_png_has_alpha_true() -> None:
    facts = inspect_image_header(_rgba_png_bytes())
    assert facts.has_alpha is True


def test_inspect_rgb_png_has_alpha_false() -> None:
    facts = inspect_image_header(_png_bytes(mode="RGB"))
    assert facts.has_alpha is False


def test_inspect_garbage_bytes_is_undecodable() -> None:
    with pytest.raises(ImageUndecodableError):
        inspect_image_header(b"this is not an image, just some random bytes")


def test_inspect_empty_bytes_is_undecodable() -> None:
    with pytest.raises(ImageUndecodableError):
        inspect_image_header(b"")


def test_inspect_gif_is_rejected_not_in_allowlist() -> None:
    """Pillow 能愉快地打开 GIF/TIFF/BMP——格式白名单才是真正挡住它们的地方。"""
    with pytest.raises(ImageUndecodableError):
        inspect_image_header(_gif_bytes())


def test_inspect_rejects_side_over_max(monkeypatch: pytest.MonkeyPatch) -> None:
    from jianti_adapters.storage import images as images_module

    # 避免真的生成一张 20000px 的图来触发这条断言，改小阈值代替。
    monkeypatch.setattr(images_module, "MAX_IMAGE_SIDE", 4)
    with pytest.raises(ImageTooLargeError):
        inspect_image_header(_png_bytes((10, 10)))


# ── assert_format_matches_declared_content_type ─────────────


def test_format_matches_declared_passes_when_consistent() -> None:
    facts = inspect_image_header(_jpeg_bytes())
    assert_format_matches_declared_content_type(facts, "image/jpeg")  # 不抛


def test_format_mismatch_when_png_bytes_declared_as_jpeg() -> None:
    """PNG 字节声明成 image/jpeg——防 polyglot 文件伪装的核心断言。"""
    facts = inspect_image_header(_png_bytes())
    with pytest.raises(ImageFormatMismatchError):
        assert_format_matches_declared_content_type(facts, "image/jpeg")


# ── assert_declared_dimensions（验收核心）───────────────────


def test_declared_dimensions_matching_actual_passes() -> None:
    facts = inspect_image_header(_png_bytes((800, 600)))
    assert_declared_dimensions(facts, 800, 600)  # 不抛


def test_declared_dimensions_800x600_but_actual_400x300_is_rejected() -> None:
    """验收清单原句：声明为 800x600 实际 400x300 的图被拒。"""
    facts = inspect_image_header(_png_bytes((400, 300)))
    with pytest.raises(ImageDimensionMismatchError) as excinfo:
        assert_declared_dimensions(facts, 800, 600)
    assert excinfo.value.extra["actual"] == [400, 300]
    assert excinfo.value.extra["declared"] == [800, 600]


# ── assert_alpha_requires_png ────────────────────────────────


def test_alpha_image_saved_as_png_extension_passes() -> None:
    facts = inspect_image_header(_rgba_png_bytes())
    assert_alpha_requires_png(facts)  # 不抛，extension 已经是 png


def test_opaque_jpeg_passes_alpha_check_trivially() -> None:
    facts = inspect_image_header(_jpeg_bytes())
    assert_alpha_requires_png(facts)  # 不抛，has_alpha 为 False


def test_alpha_image_saved_as_webp_is_rejected() -> None:
    """RGBA WEBP——``assert_alpha_requires_png`` 唯一真正会拒绝的情形，见 _rgba_webp_bytes。"""
    facts = inspect_image_header(_rgba_webp_bytes())
    assert facts.has_alpha is True
    with pytest.raises(ImageAlphaRequiresPngError):
        assert_alpha_requires_png(facts)


# ── encode_bitmap（SMask → PNG / 否则 JPEG q92）─────────────


def test_encode_bitmap_rgba_produces_png_with_alpha_intact() -> None:
    """验收清单原句：带 SMask 的图存为 PNG，透明区未变黑。"""
    image = Image.new("RGBA", (4, 4), (255, 0, 0, 0))  # 完全透明
    data, content_type, extension = encode_bitmap(image)
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    assert content_type == "image/png"
    assert extension == "png"

    reopened = Image.open(BytesIO(data))
    assert reopened.mode == "RGBA"
    alpha_min, _alpha_max = reopened.getchannel("A").getextrema()
    assert alpha_min == 0  # 透明区确实是透明的，不是被压成黑底之后的不透明


def test_encode_bitmap_rgb_produces_jpeg() -> None:
    image = Image.new("RGB", (4, 4), (0, 255, 0))
    data, content_type, extension = encode_bitmap(image)
    assert data[:2] == b"\xff\xd8"
    assert content_type == "image/jpeg"
    assert extension == "jpg"
