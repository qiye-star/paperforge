"""全系统唯一时间源。

禁止在其他地方直接调用 datetime.now()/utcnow()（见 docs/rebuild/04 的时间戳整体审计）。
"""

from datetime import UTC, datetime


def now() -> datetime:
    return datetime.now(UTC)  # noqa: TID251 -- sanctioned definition point
