"""连接测试：Pillow 合成一张 256×256 白底 PNG，上面写 ``TEST 42``，走真实多模态路径

（07 §3.4）。**必须走真实的多模态路径**，不能只调一次纯文本补全——否则无法验证模型
是否真支持图片输入。
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from io import BytesIO

from PIL import Image, ImageDraw

from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelImage,
    ResolvedModelProfile,
    TokenUsage,
    UsageContext,
    UsagePurpose,
)
from jianti_domains.ports import ModelPort

_PROBE_TEXT = "TEST 42"
_SYSTEM_PROMPT = (
    "你是一个视觉能力测试器。仔细看图片里的文字，原样返回。"
    '只输出一个 JSON 对象：{"ok": true, "text": "<图片里的文字>"}，不要输出其他内容。'
)


def make_probe_image() -> bytes:
    """旧实现用 sharp 合成同款图片；这里用 Pillow 做同样的事。"""
    image = Image.new("RGB", (256, 256), "white")
    draw = ImageDraw.Draw(image)
    draw.text((40, 110), _PROBE_TEXT, fill="black")
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


@dataclass(frozen=True, slots=True)
class ConnectionTestResult:
    ok: bool
    message: str
    usage: TokenUsage


async def run_connection_test(gateway: ModelPort, profile: ResolvedModelProfile) -> ConnectionTestResult:
    """走一次真实的 ``complete()`` 调用（非流式，走真实多模态路径），解析模型是否

    正确识别出图中文字。``ok=False`` 的两种情形都不抛异常——连接测试的失败本身是
    一个**正常的业务结果**（模型配置错了/模型不支持图片），不是网关调用异常；
    真正的调用异常（认证失败、超时等）原样从 ``gateway.complete()`` 冒泡出去，
    由路由层的错误处理器转成对应的 RFC7807 响应。
    """
    image_bytes = make_probe_image()
    request = ModelCallRequest(
        profile=profile,
        system=_SYSTEM_PROMPT,
        text="这张图片里写了什么文字？",
        meter=UsageContext(purpose=UsagePurpose.CONNECTION_TEST),
        images=(
            ModelImage(
                label="测试图片：",
                media_type="image/png",
                data_base64=base64.b64encode(image_bytes).decode("ascii"),
            ),
        ),
        json_mode=True,
    )
    result = await gateway.complete(request)

    try:
        parsed = json.loads(result.text)
    except json.JSONDecodeError:
        return ConnectionTestResult(
            ok=False, message=f"模型返回内容不是有效 JSON：{result.text[:200]}", usage=result.usage
        )
    if not isinstance(parsed, dict):
        return ConnectionTestResult(ok=False, message="模型返回的 JSON 不是一个对象", usage=result.usage)

    recognized_text = str(parsed.get("text", ""))
    if bool(parsed.get("ok")) and _PROBE_TEXT in recognized_text:
        return ConnectionTestResult(
            ok=True, message=f"连接成功，模型识别到：{recognized_text}", usage=result.usage
        )
    fallback_text = recognized_text or result.text[:200]
    return ConnectionTestResult(
        ok=False, message=f"模型未能正确识别测试图片，实际返回：{fallback_text}", usage=result.usage
    )
