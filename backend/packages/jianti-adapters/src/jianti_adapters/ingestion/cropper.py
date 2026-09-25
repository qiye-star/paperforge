"""``ImageCropPort`` 的真实（Pillow）与假（Stub）实现。docs/rebuild/08 stage 08 T12。

真正的像素算术与 JPEG 编码都在 ``jianti_adapters.storage.images``（``crop_percent_box``/
``encode_bitmap``）——这个模块只做两件事：把 Pillow 的同步 CPU 密集调用包进
``asyncio.to_thread``（``ImageCropPort.crop`` 的 Protocol docstring原话：不包这一层，
识别一整卷几十张裁剪会独占事件循环，连带把同一个事件循环上定时续租的租约心跳协程一起堵死），
以及把裁剪结果**强制**收敛成 JPEG——``jianti_domains.storage_keys.crop_key()`` 的路径模板
硬编码 ``.jpg`` 扩展名，不像 ``encode_bitmap`` 的其它调用方那样允许 PNG 分支。
"""

from __future__ import annotations

import asyncio
from io import BytesIO

from PIL import Image

from jianti_adapters.storage.images import crop_percent_box, encode_bitmap
from jianti_domains.ingestion.ports import CropResult, PercentBox


def _crop_sync(page_image: bytes, box: PercentBox) -> CropResult:
    with Image.open(BytesIO(page_image)) as opened:
        opened.load()  # 立即解码像素数据——不能让返回的裁剪结果依赖仍然打开的 BytesIO
        cropped = crop_percent_box(opened, x=box.x, y=box.y, width=box.width, height=box.height)

    # crop_key() 的路径模板永远以 .jpg 结尾（storage_keys.py），题图裁剪的输出因此必须
    # 恒为 JPEG——不能走 encode_bitmap 的 PNG 分支，哪怕源页面图片本身带 alpha 通道或
    # 调色板透明信息。显式转 RGB 并清掉 Pillow 在 P→RGB convert() 时可能残留的
    # "transparency" info（已用 Pillow 实测确认：调色板图的透明色索引会被原样带进转换后
    # RGB 图的 .info 字典，即便 RGB 模式本身没有 alpha 通道）——否则 encode_bitmap 的
    # has_alpha 探测会被这个陈旧字段误导，产出一个 content_type=png 但 key 是 .jpg 的
    # 不一致对象。
    flattened = cropped.convert("RGB")
    flattened.info.pop("transparency", None)
    data, content_type, _extension = encode_bitmap(flattened)

    return CropResult(data=data, content_type=content_type, width=flattened.width, height=flattened.height)


class PillowCropper:
    """``ImageCropPort`` 的真实实现：``asyncio.to_thread`` 包住的 Pillow 裁剪 + 编码。"""

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        return await asyncio.to_thread(_crop_sync, page_image, box)


class StubCropper:
    """``ImageCropPort`` 的假实现：返回固定字节，不做任何真实解码/裁剪。

    供不需要真实裁剪结果的测试/装配路径使用（比如只关心"裁剪调用发生过几次"的服务层
    单测——那些测试用 ``tests/unit/_fake_extraction.py::FakeCropper``，这个类是给
    需要一个**真正满足 ``ImageCropPort`` 协议、但不想拉 Pillow 真跑一次编解码**的场景，
    例如装配层的冒烟测试）。
    """

    def __init__(
        self,
        *,
        data: bytes = b"\xff\xd8\xff\xd9",  # 最小的、结构合法的空 JPEG（SOI 后紧跟 EOI）
        content_type: str = "image/jpeg",
        width: int = 1,
        height: int = 1,
    ) -> None:
        self._result = CropResult(data=data, content_type=content_type, width=width, height=height)

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        return self._result
