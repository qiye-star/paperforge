"""db：SQLAlchemy 模型、会话、仓储实现。

见 docs/rebuild/04。40 张表的模型定义在 ``db.models``；Alembic 迁移在仓库根的
``alembic/``（不在这个包里——迁移是独立于代码版本演进的历史记录）。
"""

from jianti_adapters.db.engine import get_engine
from jianti_adapters.db.repository import PlatformRepository, TenantRepository
from jianti_adapters.db.session import session_factory, session_scope

__all__ = [
    "PlatformRepository",
    "TenantRepository",
    "get_engine",
    "session_factory",
    "session_scope",
]
