"""``jianti_api.export_openapi`` —— 导出产物本身的性质，不是 OpenAPI 内容（那部分见

``test_openapi_contract.py``）。``make contract-check`` 的 ``git diff --exit-code`` 完全
建立在"两次导出字节相同"这个假设上，这里的确定性测试就是在保护那条验收。
"""

from __future__ import annotations

import json

from jianti_api.export_openapi import render


def test_render_returns_bytes_ending_in_newline() -> None:
    data = render()
    assert isinstance(data, bytes)
    assert data.endswith(b"\n")


def test_render_decodes_as_utf8_and_parses_as_json() -> None:
    data = render()
    parsed = json.loads(data.decode("utf-8"))
    assert "paths" in parsed
    assert parsed["paths"]


def test_render_is_byte_for_byte_deterministic_across_calls() -> None:
    """``make contract-check`` 的 ``git diff --exit-code`` 假设两次导出完全一致——

    如果 Pydantic 的 ref 收集顺序在某个小版本抖动，这条测试会先红，而不是让 CI 报一个
    看起来毫无关联的巨大 diff。
    """
    assert render() == render()


def test_chinese_summaries_are_not_escaped() -> None:
    data = render()
    text = data.decode("utf-8")
    assert "健康检查" in text
    assert r"\u" not in text
