"""``HttpModelGateway`` 与 ``ScriptedModel`` 都实现 ``ModelPort``——这条断言的真正价值

在 mypy strict 时被检查（一个方法名拼错、签名对不上，这里就会先红于运行时），运行时开销
为零：``ModelPort`` 没有标 ``runtime_checkable``，``isinstance`` 用不了，静态赋值是唯一
可行的检查方式（照抄 ``tests/unit/test_storage_port_conformance.py`` 的写法）。
"""

from __future__ import annotations

from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.gateway import HttpModelGateway
from jianti_domains.ports import ModelPort

_fake_port: ModelPort = ScriptedModel()
_real_port: ModelPort = HttpModelGateway()


def test_scripted_model_satisfies_the_model_port_protocol() -> None:
    assert isinstance(_fake_port, ScriptedModel)


def test_http_model_gateway_satisfies_the_model_port_protocol() -> None:
    assert isinstance(_real_port, HttpModelGateway)
