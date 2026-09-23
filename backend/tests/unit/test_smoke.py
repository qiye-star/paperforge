"""骨架阶段的冒烟测试：确认五个包都能被导入，且依赖方向没有被破坏。"""

import jianti_adapters
import jianti_api
import jianti_core
import jianti_domains
import jianti_worker


def test_all_packages_importable() -> None:
    assert jianti_core.__doc__
    assert jianti_domains.__doc__
    assert jianti_adapters.__doc__
    assert jianti_api.__doc__
    assert jianti_worker.__doc__


def test_time_source_is_timezone_aware() -> None:
    from jianti_core.time import now

    assert now().tzinfo is not None
