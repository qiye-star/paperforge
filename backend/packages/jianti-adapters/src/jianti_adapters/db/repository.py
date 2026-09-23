"""仓储基类：按租户强制过滤，接口层拿不到未过滤的 session（docs/rebuild/04 §6）。

「跨租户访问一律返回 404，不是 403」这条隔离规则（docs/rebuild/01 §2.3 规则 3）
靠两层保险落地：第一层是 TenantScoped mixin 在模型上强制 tenant_id 列（见
db/mixins.py），第二层就是这里——普通业务代码只应该拿到 ``TenantRepository``，
它的每一次查询都自动带上 ``WHERE tenant_id = :tenant``，越权访问会先撞见
"这一行按当前租户过滤后不存在"，从而自然映射到 404。真正需要跨租户读取的场景
（运营后台）必须显式用另一个类 ``PlatformRepository``——这是一个可以在代码里
grep 出来的类型区分，不是一个容易被遗忘的布尔开关。
"""

from __future__ import annotations

from typing import Any, Protocol
from uuid import UUID

from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped


class _IdentifiedAndScoped(Protocol):
    """仅用于约束 TypeVar 的边界，不是真实模型、不挂 Base、不建表。

    **必须是 ``Protocol``（结构化），不能是普通类。** 早先这里是
    ``class _IdentifiedAndScoped(UUIDPrimaryKey, TenantScoped)``——业务模型
    （``Question``/``Document`` 等）确实都带 ``UUIDPrimaryKey``/``TenantScoped``
    这两个 mixin，但它们是各自**直接**继承这两个 mixin，不是继承这个类本身；
    mypy 对 TypeVar bound 做的是**名义**子类型检查，不会因为"两边都混入了同样的
    mixin"就判定满足 bound。06 第一次真正用 ``TenantRepository[Question]`` 时
    （``jianti_api/routers/questions.py``）就撞上了这个问题——之前这个类从未被
    实例化过，没人踩到。换成 Protocol 后是结构化匹配：只要有 ``id``/``tenant_id``
    这两个字段，不管通过哪条继承链拿到的都算数。

    绝大多数业务模型同时用 ``UUIDPrimaryKey`` + ``TenantScoped`` 这两个 mixin（见
    db/models/ 下的大多数类），但也有例外（比如 DocumentJob 用 document_id
    做主键、TenantSettings 用 tenant_id 做主键，没有独立的 id 列）——那类模型
    不适配这里的 ``get()``，需要在各自的仓储子类里另写按主键查询的方法。
    """

    id: Mapped[UUID]
    tenant_id: Mapped[UUID]


class TenantRepository[ModelT: _IdentifiedAndScoped]:
    """业务代码的默认仓储基类。子类设置 ``model`` 并按需加特定查询方法。"""

    model: type[ModelT]

    def __init__(self, session: AsyncSession, tenant_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id

    @property
    def session(self) -> AsyncSession:
        return self._session

    @property
    def tenant_id(self) -> UUID:
        return self._tenant_id

    def _scoped(self, stmt: Select[Any]) -> Select[Any]:
        return stmt.where(self.model.tenant_id == self._tenant_id)

    async def get(self, entity_id: UUID) -> ModelT | None:
        stmt = self._scoped(select(self.model).where(self.model.id == entity_id))
        return (await self._session.execute(stmt)).scalar_one_or_none()

    def add(self, obj: ModelT) -> ModelT:
        """插入前强制把 tenant_id 钉死成当前上下文的租户——调用方传错了也纠正得回来，

        而不是让一次疏忽的赋值悄悄把数据写进别的租户名下。
        """
        # SQLAlchemy 的类型支持把 Mapped[UUID] 在真正的 declarative 类上特化成「类级别访问
        # 像 InstrumentedAttribute、实例级别赋值收 UUID」，但这个特化只认得到具体的 declarative
        # 类，认不出一个只声明了 `tenant_id: Mapped[UUID]` 的 Protocol——ModelT 在这里是通过
        # Protocol 边界间接认出来的，因此实例赋值这一行在 mypy 看来类型是 Mapped[UUID] 而不是
        # UUID。运行时完全正确（obj 永远是真正的 declarative 实例），忽略这一行没有风险。
        obj.tenant_id = self._tenant_id  # type: ignore[assignment]
        self._session.add(obj)
        return obj


class PlatformRepository:
    """运营后台专用的跨租户只读仓储。不注入任何 tenant_id 过滤——

    只应该被 jianti_api 里明确标注为运营端点的处理器使用（见 docs/rebuild/05
    的 ops pool 校验），普通业务端点的依赖注入永远不应该产出这个类的实例。
    """

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    @property
    def session(self) -> AsyncSession:
        return self._session
