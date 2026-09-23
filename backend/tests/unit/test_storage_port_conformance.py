"""``InMemoryStorage`` 实现 ``StoragePort``——这条断言的真正价值在 mypy strict 时被检查

（一个方法名拼错、签名对不上，这里就会先红于运行时），运行时开销为零：``StoragePort``
没有标 ``runtime_checkable``，``isinstance`` 用不了，静态赋值是唯一可行的检查方式。
"""

from __future__ import annotations

from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.ports import StoragePort

_port: StoragePort = InMemoryStorage()


def test_in_memory_storage_satisfies_the_storage_port_protocol() -> None:
    """运行时部分：上面那行赋值才是真正的检查点（mypy strict），这里只确认模块能正常导入

    且赋值确实发生过，给这个纯类型断言文件一个可运行的测试名字。
    """
    assert isinstance(_port, InMemoryStorage)
