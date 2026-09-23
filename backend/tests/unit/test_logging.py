"""``jianti_core.logging`` —— JSON 格式化器与请求上下文 contextvar。"""

from __future__ import annotations

import json
import logging
import sys

import pytest

from jianti_core.logging import JsonFormatter, request_id_var, tenant_id_var


def _make_record(msg: str = "hello", *, exc_info: bool = False) -> logging.LogRecord:
    exc = None
    if exc_info:
        try:
            raise ValueError("boom")
        except ValueError:
            exc = sys.exc_info()
    return logging.LogRecord(
        name="jianti.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg=msg,
        args=(),
        exc_info=exc,
    )


@pytest.fixture(autouse=True)
def _reset_context_vars() -> None:
    request_id_var.set("")
    tenant_id_var.set("")


def test_output_is_valid_json_with_core_fields() -> None:
    formatter = JsonFormatter()
    line = formatter.format(_make_record("hello world"))
    payload = json.loads(line)
    assert payload["msg"] == "hello world"
    assert payload["level"] == "INFO"
    assert payload["logger"] == "jianti.test"
    assert "ts" in payload


def test_chinese_content_is_not_escaped() -> None:
    formatter = JsonFormatter()
    line = formatter.format(_make_record("题库导入失败"))
    assert "题库导入失败" in line
    escape_prefix = chr(92) + "u"  # 反斜杠 + u，避免源码里直接写出截断的 Unicode 转义序列
    assert escape_prefix not in line


def test_request_id_and_tenant_id_carried_from_contextvars() -> None:
    request_id_var.set("01J000000000000000000000")
    tenant_id_var.set("11111111-1111-1111-1111-111111111111")

    payload = json.loads(JsonFormatter().format(_make_record()))
    assert payload["requestId"] == "01J000000000000000000000"
    assert payload["tenantId"] == "11111111-1111-1111-1111-111111111111"


def test_absent_context_vars_are_omitted_not_empty_strings() -> None:
    payload = json.loads(JsonFormatter().format(_make_record()))
    assert "requestId" not in payload
    assert "tenantId" not in payload


def test_exception_info_is_included_when_present() -> None:
    payload = json.loads(JsonFormatter().format(_make_record(exc_info=True)))
    assert "excInfo" in payload
    assert "ValueError" in payload["excInfo"]
    assert "boom" in payload["excInfo"]
