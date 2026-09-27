"""题图 SVG -> PNG 栅格化（D2：resvg-py 取代旧实现的 sharp，docs/rebuild/11 §一 第 8 条）。

存进对象存储的键固定是 ``jianti_domains.storage_keys.generated_key(document_id, question_id)``
→ ``.../diagram.png``，``Purpose.GENERATED`` 只收 ``image/png``——这里只负责把
``jianti_domains.bank.diagrams.render_question_diagram_svg`` 产出的 SVG 字符串变成 PNG 字节，
不碰存储、不碰题图 DSL 的校验规则。

resvg 渲染中文靠系统字体，容器里装的是 ``fonts-wqy-microhei``（见 ``deploy/api.Dockerfile`` 的
``runtime`` 层）；本机已用 resvg-py 0.5.0 实测中文、箭头 marker、虚线均正确（docs/rebuild/11 §一）。
"""

from __future__ import annotations

import resvg_py

from jianti_core.errors import JiantiError

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def render_diagram_png(svg: str) -> bytes:
    """SVG -> PNG（旧实现用 sharp，这里换 resvg）。

    失败（SVG 非法、resvg 内部错误）一律折成 ``JiantiError``，不透传第三方异常类型——调用方
    （识题/变式服务）只认识 ``jianti_core.errors`` 这一套。
    """
    try:
        data = bytes(resvg_py.svg_to_bytes(svg_string=svg))
    except ValueError as exc:
        raise JiantiError("题图渲染失败") from exc
    if not data.startswith(PNG_MAGIC):
        raise JiantiError("题图渲染失败")
    return data
