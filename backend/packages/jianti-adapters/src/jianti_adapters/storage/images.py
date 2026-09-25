"""图片嗅探、尺寸断言、位图编码——纯 Pillow 逻辑，不碰 ``StoragePort``（那一层的编排在

``jianti_adapters.storage.validation``）。移植自旧系统 ``lib/page-image.ts::validatePageImage``，
用 sharp 做的四件事这里用 Pillow 做，两点已知差异记在各函数的 docstring 里。
"""

from __future__ import annotations

import math
import warnings
from dataclasses import dataclass
from io import BytesIO
from typing import Final

from PIL import Image, UnidentifiedImageError

from jianti_core.errors import (
    ImageAlphaRequiresPngError,
    ImageDimensionMismatchError,
    ImageFormatMismatchError,
    ImageTooLargeError,
    ImageUndecodableError,
)
from jianti_domains.storage_keys import MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE

#: 嗅探出的 Pillow 格式名 → (MIME, key 用的扩展名)。旧系统 lib/page-image.ts 的
#: pageImageFormats 同款三元组，webp 被列入是因为浏览器端渲染管线本来就可能产出它。
ALLOWED_FORMATS: Final[dict[str, tuple[str, str]]] = {
    "JPEG": ("image/jpeg", "jpg"),
    "PNG": ("image/png", "png"),
    "WEBP": ("image/webp", "webp"),
}

#: 承载透明通道的 Pillow mode；调色板模式（P）本身不算，但它可能通过 info["transparency"]
#: 引用一个透明色索引，has_alpha 的判定要把这种情况也算进去。
_ALPHA_MODES: Final[frozenset[str]] = frozenset({"RGBA", "LA", "PA"})


@dataclass(frozen=True, slots=True)
class ImageFacts:
    format: str
    content_type: str
    extension: str
    width: int
    height: int
    has_alpha: bool


def inspect_image_header(head: bytes) -> ImageFacts:
    """只读文件头（调用方按 06 §4.4 的约定传 64KiB），不解码整张图。

    ``Image.open()`` 本身是惰性的——``.format``/``.size``/``.mode`` 在打开时就已经从文件头
    解析出来，不需要调用 ``.load()``。这与旧系统 ``sharp(bytes).metadata()``（同样只解析头，
    从未调用过 ``.toBuffer()``）安全属性相同，但 IO 量从最多 20MB 降到 64KiB；真正需要整张图
    像素数据的场景（08 阶段 worker 裁剪题图）本来就要把全部字节读进内存，不在这个函数的职责里。

    **刻意不修改 ``Image.MAX_IMAGE_PIXELS``**——它是进程级全局状态，改了会影响这个进程里
    所有其他 Pillow 调用；而且 Pillow 的默认值（约 8900 万像素）本来就比我们自己的
    ``MAX_IMAGE_PIXELS``（4000 万）更宽松，只能是一层多余的外部保护，真正生效的判定用
    我们自己的常量在下面显式做一次。
    """
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            image = Image.open(BytesIO(head))
            image_format = image.format
            width, height = image.size
            mode = image.mode
            has_transparency_info = "transparency" in image.info
    except (
        UnidentifiedImageError,
        OSError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ) as exc:
        raise ImageUndecodableError() from exc

    if image_format not in ALLOWED_FORMATS:
        raise ImageUndecodableError(f"不支持的图片格式：{image_format}")

    if (
        width <= 0
        or height <= 0
        or width > MAX_IMAGE_SIDE
        or height > MAX_IMAGE_SIDE
        or width * height > MAX_IMAGE_PIXELS
    ):
        raise ImageTooLargeError()

    content_type, extension = ALLOWED_FORMATS[image_format]
    has_alpha = mode in _ALPHA_MODES or has_transparency_info

    return ImageFacts(
        format=image_format,
        content_type=content_type,
        extension=extension,
        width=width,
        height=height,
        has_alpha=has_alpha,
    )


def assert_format_matches_declared_content_type(facts: ImageFacts, declared_content_type: str) -> None:
    """嗅探出的实际格式必须匹配客户端声明的 Content-Type——防止一个 polyglot 文件

    （比如藏了 HTML 的 JPEG）借着一个图片 Content-Type 混进存储桶。
    """
    if facts.content_type != declared_content_type:
        raise ImageFormatMismatchError()


def assert_declared_dimensions(facts: ImageFacts, declared_width: int, declared_height: int) -> None:
    """解码出的实际宽高必须与客户端声明的宽高**精确**相等，不是"差不多"。

    ``question_assets.bbox``/``question_regions.bbox`` 存的是百分比，识题与裁剪时会乘回
    页面的像素宽高还原成绝对坐标——客户端谎报尺寸会让这一页的每个裁剪都静默错位，
    且这个错位是永久性的（题目一旦入库，谁都不会再去核对原始像素）。这条断言不能删，
    旧系统 ``lib/page-image.ts::validatePageImage`` 有完全同款的检查。
    """
    if facts.width != declared_width or facts.height != declared_height:
        raise ImageDimensionMismatchError(
            actual=[facts.width, facts.height], declared=[declared_width, declared_height]
        )


def assert_alpha_requires_png(facts: ImageFacts) -> None:
    """``xobjects/`` 的对象带透明通道时必须是 PNG——JPEG 没有 alpha 通道，会把透明区

    压成黑底，几何图形题最容易在这里中招。08b 阶段的 XObject 抽取跑在浏览器（pdf.js），
    Python 从未见过原始的 SMask；这个函数是**强制**这条规则的地方，不是实现它。
    """
    if facts.has_alpha and facts.extension != "png":
        raise ImageAlphaRequiresPngError()


def encode_bitmap(image: Image.Image) -> tuple[bytes, str, str]:
    """位图 → (bytes, content_type, extension)。带 alpha/调色板透明信息 → PNG；否则

    展平成 RGB → JPEG quality=92。供 08 阶段 worker 的服务端裁剪路径使用（旧系统
    ``app/api/extract/route.ts::prepareAssetCrops`` 证明这一步本来就是服务端做的）。

    **输出不会与旧系统逐字节一致，也不该去凑**：旧系统用 sharp 的 mozjpeg 编码器
    （``.jpeg({ quality: 92, mozjpeg: true })``），这里是 Pillow 内置的 libjpeg-turbo，
    视觉等价但字节不同。仓库里唯一的黄金哈希是变式**内容**哈希（docs/rebuild/11 §3），
    没有任何东西依赖图片字节本身。``optimize=True, progressive=True`` 是 mozjpeg 那个
    选项在 libjpeg-turbo 这边最接近的等价物（哈夫曼表二次优化 + 渐进式编码），stage 08
    T12 的题图裁剪路径（``jianti_adapters.ingestion.cropper``）要求这两个标志。
    """
    has_alpha = image.mode in _ALPHA_MODES or "transparency" in image.info
    if has_alpha:
        buffer = BytesIO()
        rgba = image if image.mode == "RGBA" else image.convert("RGBA")
        rgba.save(buffer, format="PNG")
        return buffer.getvalue(), "image/png", "png"

    buffer = BytesIO()
    rgb = image if image.mode == "RGB" else image.convert("RGB")
    rgb.save(buffer, format="JPEG", quality=92, optimize=True, progressive=True)
    return buffer.getvalue(), "image/jpeg", "jpg"


def percent_box_to_pixels(
    image_width: int, image_height: int, *, x: float, y: float, width: float, height: float
) -> tuple[int, int, int, int]:
    """0-100 百分比 bbox → 像素框 ``(left, top, box_width, box_height)``。

    与旧系统 ``app/api/extract/route.ts:54-57``（sharp ``.extract()`` 调用点）逐行对齐：

    ```
    left   = min(W-1, max(0, floor(W * x/100)))
    top    = min(H-1, max(0, max(0, floor(H * y/100))))
    width  = max(1, min(W-left, round(W * width/100)))
    height = max(1, min(H-top,  round(H * height/100)))
    ```

    ``round()`` 用的是 JS ``Math.round`` 语义（非负数时恒为「四舍五入进一」），不是
    Python 内置 ``round()`` 的银行家舍入（``round(2.5) == 2``，``Math.round(2.5) == 3``）——
    这里用 ``math.floor(v + 0.5)`` 精确复刻前者，避免半整数边界上的裁剪框差一像素。
    """
    left = min(image_width - 1, max(0, math.floor(image_width * x / 100)))
    top = min(image_height - 1, max(0, math.floor(image_height * y / 100)))
    box_width = max(1, min(image_width - left, math.floor(image_width * width / 100 + 0.5)))
    box_height = max(1, min(image_height - top, math.floor(image_height * height / 100 + 0.5)))
    return left, top, box_width, box_height


def crop_percent_box(
    image: Image.Image, *, x: float, y: float, width: float, height: float
) -> Image.Image:
    """按 0-100 百分比 bbox 从一张已解码的位图裁出子图。像素框换算见 ``percent_box_to_pixels``。"""
    left, top, box_width, box_height = percent_box_to_pixels(
        image.width, image.height, x=x, y=y, width=width, height=height
    )
    return image.crop((left, top, left + box_width, top + box_height))
