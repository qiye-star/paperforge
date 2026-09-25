"""SSE 原始响应体 → 事件列表的最小解析器，供 ``test_document_events.py``/

``test_queue_router.py``/``test_sse.py`` 共用。只解析这几个测试实际产出的形状（一个
事件最多一行 ``id:``/``event:``/``data:``，``sse_starlette`` 默认分隔符 ``\\r\\n``），
不是通用的 SSE 解析器。docs/rebuild/08 stage 08 T15。
"""

from __future__ import annotations


def parse_sse(text: str) -> list[dict[str, str]]:
    """把原始 SSE 响应体切成一串 ``{"event": ..., "id": ..., "data": ...}``。"""
    events: list[dict[str, str]] = []
    for block in text.replace("\r\n", "\n").split("\n\n"):
        if not block.strip():
            continue
        fields: dict[str, str] = {}
        for line in block.split("\n"):
            if ":" not in line:
                continue
            key, _, value = line.partition(":")
            fields[key] = value.lstrip(" ")
        if fields:
            events.append(fields)
    return events
