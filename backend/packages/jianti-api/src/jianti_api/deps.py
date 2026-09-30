"""依赖注入链：``current_claims`` → ``current_user`` → ``current_tenant`` → ``require(action)``，

外加旁路的 ``require_ops``。这是把旧系统「无条件信任一个请求头」变成「有门且门是对的」的
落点——docs/rebuild/05 §3.3、§4。

## 为什么是四段链而不是一步到位

每一段只回答一个问题，且每一段的失败语义都不同：

- ``current_claims``：你带的 token 有效吗？无效 → **401**。
- ``current_user``：这个 token 对应的用户在本地有镜像吗？没有 → **401**（多半是从未 exchange 过，
  或者本地库被重置过）。
- ``current_tenant``：你在请求的这个空间里有身份吗？没有成员关系 → **403**（账号本身没问题，
  只是哪都没加入）；带了别的租户 id → **404**（不是成员，不暴露"这个租户是否存在"）。
- ``require(action)``：你的角色允许做这件事吗？不允许 → **404**（统一策略：无权与不存在同一响应，
  不给探测者留信息差）。

拆开来还有一个实际好处：``require_ops`` 只依赖到 ``current_claims`` 那一层就够了——运营账号
没有 ``tenant_members`` 行，如果 ``require_ops`` 也经过 ``current_tenant``，运营账号访问
运营端点反而会先撞上"账号尚未加入任何空间"的 403，这是不对的。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Annotated, Any, cast
from uuid import UUID

import redis.asyncio as redis_asyncio
from fastapi import Depends, Header
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.health import HealthRedis
from jianti_adapters.auth.casdoor_admin import CasdoorAdminClient, UnconfiguredCasdoorAdmin
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.membership import SqlMembershipPort
from jianti_adapters.auth.sync import get_user_by_casdoor_id
from jianti_adapters.auth.verify import is_ops_organization, verify_token
from jianti_adapters.db.enums import UserStatus
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.session import session_scope
from jianti_adapters.models.factory import get_model_discovery, get_model_gateway
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.repository import (
    ScopedQuotaRepository,
    ScopedUsageRepository,
    SqlQuotaRepository,
    SqlUsageRepository,
)
from jianti_adapters.queue.pool import get_task_queue
from jianti_adapters.queue.progress import ProgressBus
from jianti_adapters.storage.factory import get_storage
from jianti_core.config import settings
from jianti_core.errors import (
    AccountDisabledError,
    ForbiddenError,
    NotFoundError,
    TenantDisabledError,
    UnauthenticatedError,
)
from jianti_core.logging import tenant_id_var
from jianti_core.types import TenantContext
from jianti_domains.billing.ports import ModelListingPort
from jianti_domains.identity.policy import Action, can
from jianti_domains.identity.ports import CasdoorAdminPort, Membership
from jianti_domains.ports import ModelPort, StoragePort, TaskQueuePort

_BEARER_PREFIX = "Bearer "

#: ``progress_bus()`` 的模块级惰性单例——见该函数 docstring。``None`` 表示"还没建过"。
_progress_bus: ProgressBus | None = None
#: 守住"只建一次"这件事的锁——``ProgressBus.create()`` 本身是协程（需要真的 await 一次
#: Redis 连接池的懒构造），不能像 ``get_model_gateway()``/``get_task_queue()`` 那样直接
#: ``@lru_cache`` 包一个同步函数；两个并发请求同时打进这个依赖时，如果不加锁，可能会各自
#: 都判断"还没建过"然后各建一份连接池，泄漏掉其中一份永远不会被关闭的连接。
_progress_bus_lock = asyncio.Lock()


async def storage() -> StoragePort:
    """``jianti_adapters.storage.factory.get_storage()`` 是唯一实现——没有可切换的后端，

    见该模块的文档字符串。测试用 ``app.dependency_overrides[storage]`` 覆盖成
    ``InMemoryStorage()``，跟 ``get_session`` 的覆盖方式一致。
    """
    return get_storage()


async def get_casdoor_admin() -> CasdoorAdminPort:
    """Casdoor 管理 API 端口（阶段 14 A4）。未配置 ``CASDOOR_MGMT_CLIENT_ID/SECRET`` 时返回桩，

    桩的任何调用都抛 503 ``casdoor_admin_unavailable``——不静默降级。测试用
    ``app.dependency_overrides[get_casdoor_admin]`` 覆盖成 ``FakeCasdoorAdmin()``。
    """
    client_id = settings.casdoor_mgmt_client_id
    secret = settings.casdoor_mgmt_client_secret
    if not client_id or secret is None or not secret.get_secret_value():
        return UnconfiguredCasdoorAdmin()
    return CasdoorAdminClient(
        base_url=settings.casdoor_endpoint,
        client_id=client_id,
        client_secret=secret.get_secret_value(),
    )


async def get_session() -> AsyncIterator[AsyncSession]:
    """每请求一个会话，正常返回提交、异常回滚（见 db/session.py::session_scope 的语义）。"""
    async with session_scope() as session:
        yield session


async def model(
    ctx: Annotated[TenantContext, Depends(current_tenant)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ModelPort:
    """与 ``storage()`` 同一形状——``get_model_gateway()`` 是唯一实现，测试用

    ``app.dependency_overrides[model]`` 覆盖成 ``ScriptedModel(...)``。

    返回的不是裸网关，而是包了配额检查与用量落库的 ``MeteredModel``——领域服务
    （08 的识题管道、11 的变式生成）拿到的永远是"计量过的" ``ModelPort``，没有第二条
    绕开计量的路径。``SqlQuotaRepository`` 用这个请求的 session（纯读取，读失败不会被
    悄悄吞掉）；``SqlUsageRepository.insert()`` 内部另开短事务，见该类的说明。
    """
    return MeteredModel(
        get_model_gateway(),
        quota=SqlQuotaRepository(session),
        sink=SqlUsageRepository(session, ctx.tenant_id),
        ctx=ctx,
    )


async def scoped_model(ctx: Annotated[TenantContext, Depends(current_tenant)]) -> ModelPort:
    """``model()`` 的长调用版本（docs/rebuild/11 Task 9）：配额读取与用量写入每次各开一个**短**会话。

    变式生成是同步请求（R1），一次请求里要跑一到两次、每次可能几分钟的模型调用。``model()`` 的
    ``SqlQuotaRepository(session)``/``SqlUsageRepository(session, …)`` 在每次调用前用请求会话读配额
    ——那次读会开事务、借出一条连接，直到下一次阶段提交才还回去：整个模型调用期间这条连接都
    idle-in-transaction（十几个并发生成就能耗尽连接池，事务还持着 AccessShareLock）。这里换成
    worker 同款的 ``ScopedQuotaRepository``/``ScopedUsageRepository``（``jianti_worker.tasks.extraction
    ._build_model``），计量逻辑不变。其余路由的调用都很短，仍用 ``model()``。

    测试用 ``app.dependency_overrides[scoped_model]`` 覆盖，与 ``model`` 一致。
    """
    return MeteredModel(
        get_model_gateway(),
        quota=ScopedQuotaRepository(),
        sink=ScopedUsageRepository(ctx.tenant_id),
        ctx=ctx,
    )


async def model_discovery() -> ModelListingPort:
    """拉取服务商模型列表（docs/rebuild/10c）。不计量、不经过 ``MeteredModel``——列模型不消耗
    token。测试用 ``app.dependency_overrides[model_discovery]`` 覆盖。
    """
    return get_model_discovery()


async def task_queue() -> TaskQueuePort:
    """``jianti_adapters.queue.pool.get_task_queue()`` 是唯一实现——与 ``storage()``/
    ``model()`` 同一个"生产只有一种实现，测试用 ``app.dependency_overrides`` 换成假的"
    形状。``get_task_queue()`` 自己已经是一个惰性单例（``jianti_adapters/queue/pool.py``
    模块级 ``_pool``），这里不需要重复加一层缓存。
    """
    return await get_task_queue()


_health_redis: Any = None


async def health_redis() -> HealthRedis:
    """平台健康检查用的 Redis 客户端（惰性单例，懒连接）；测试用 ``dependency_overrides`` 换假的。"""
    global _health_redis
    if _health_redis is None:
        _health_redis = redis_asyncio.Redis.from_url(settings.redis_url, decode_responses=True)
    return cast(HealthRedis, _health_redis)


async def progress_bus() -> ProgressBus:
    """``ProgressBus.create()`` 是唯一实现，惰性单例——与 ``get_model_gateway()``
    （``jianti_adapters/models/factory.py``）同一个"生产环境只有一种实现，进程内只建一次"
    的形状，但不能照抄它的 ``@lru_cache`` 写法：``get_model_gateway()`` 包的是一个**同步**
    构造函数（``HttpModelGateway()`` 的裸构造不需要 IO），``@lru_cache`` 缓存的是它的返回值
    本身；而 ``ProgressBus.create()`` 是一个**协程**——``@lru_cache`` 只能缓存"调用这个
    同步函数拿到的结果"，包不住"第一次调用时需要真的 await 一次"这件事。

    这里改用一把模块级 ``asyncio.Lock`` 守住的双重检查锁定：多数请求直接读全局变量
    （无锁、零开销）；只有"确实还没建过"时才进锁，且进锁后重新检查一遍（防止两个并发
    请求都在锁外看到 ``None``、都排队等锁、第一个建好之后第二个不需要再建一次）。

    测试用 ``app.dependency_overrides[progress_bus]`` 换成假的 ``ProgressBus``-like 对象
    （只需要满足 ``subscribe()``/``current_seq()`` 两个方法的结构，不需要真的是这个类）。
    """
    global _progress_bus
    if _progress_bus is None:
        async with _progress_bus_lock:
            if _progress_bus is None:
                _progress_bus = await ProgressBus.create()
    return _progress_bus


async def current_claims(authorization: Annotated[str | None, Header()] = None) -> TokenClaims:
    """解析 ``Authorization: Bearer <token>`` 并验签。

    没带头、格式不对、验签失败——**都是同一个 401**，不向客户端区分具体原因
    （区分了就是给暴力试探提供反馈信道），细节留在服务端异常链里。
    """
    if not authorization or not authorization.startswith(_BEARER_PREFIX):
        raise UnauthenticatedError()
    token = authorization.removeprefix(_BEARER_PREFIX).strip()
    return await verify_token(token)


async def current_user(
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> User:
    """token 有效，但本地有没有这个用户的镜像行。

    正常流程里这里不会落空——``/auth/exchange`` 和 ``/auth/refresh`` 都会先 upsert 再发 token。
    落空说明本地库被重置过、或者有人拿着一个从未走过交换流程的 token（理论上不可能，
    因为验签已经要求它是 Casdoor 签发的，但"验签通过"不等于"本地已同步"，两者是独立的失效模式）。
    """
    user = await get_user_by_casdoor_id(session, claims.sub)
    if user is None:
        raise UnauthenticatedError("账号尚未完成登录同步，请重新登录")
    ensure_user_active(user)
    return user


def ensure_user_active(user: User) -> None:
    """阶段 14 R2：被停用的账号一律 403 ``account_disabled``。``/auth/exchange``、``/auth/refresh``
    与 ``current_user`` 共用，口径唯一。
    """
    if user.status != UserStatus.ACTIVE:
        raise AccountDisabledError()


async def ensure_has_usable_tenant(session: AsyncSession, user: User) -> list[Membership]:
    """返回用户的可用（active 租户）成员关系；有成员行但全部被停用/软删除 → ``tenant_disabled``。

    没有任何成员行（运营用户、尚未加入空间）不算停用，原样返回空列表。
    """
    port = SqlMembershipPort(session)
    memberships = list(await port.list_for_user(user.id))
    if not memberships and await port.list_blocked_tenant_ids(user.id):
        raise TenantDisabledError()
    return memberships


async def current_tenant(
    user: Annotated[User, Depends(current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    x_tenant_id: Annotated[UUID | None, Header(alias="X-Tenant-Id")] = None,
) -> TenantContext:
    """docs/rebuild/05 §3.3，原样照抄。

    前端传的 ``X-Tenant-Id`` 必须校验用户确实是该租户成员，否则就是把旧系统「信任请求头」
    的毛病换了个名字。不传时取第一个成员关系（单租户用户免传）；传了但不是成员 → 404，
    不是成员本身没有"该资源"的概念，回 404 而不是"你无权访问"更符合"不泄露资源是否存在"。
    """
    port = SqlMembershipPort(session)
    memberships = await port.list_for_user(user.id)
    if not memberships:
        # 阶段 14 R2：有成员行但空间全被停用/软删除 → tenant_disabled，与"哪都没加入"区分。
        if await port.list_blocked_tenant_ids(user.id):
            raise TenantDisabledError()
        raise ForbiddenError("账号尚未加入任何空间")
    chosen: Membership | None
    if x_tenant_id is None:
        chosen = memberships[0]
    else:
        chosen = next((m for m in memberships if m.tenant_id == x_tenant_id), None)
        if chosen is None:
            # 显式指名一个被停用的租户：是成员 → tenant_disabled；不是成员 → 404（不泄露存在性）。
            if x_tenant_id in await port.list_blocked_tenant_ids(user.id):
                raise TenantDisabledError()
            raise NotFoundError()
    # 鉴权通过之后才知道租户是谁，比 RequestContextMiddleware 的 request_id_var 晚一步设置；
    # 这样 jianti_adapters 深处的日志（比如一条慢查询告警）也能带上 tenantId。
    tenant_id_var.set(str(chosen.tenant_id))
    return TenantContext(tenant_id=chosen.tenant_id, role=chosen.role, user_id=user.id)


async def require_ops(
    claims: Annotated[TokenClaims, Depends(current_claims)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> TokenClaims:
    """运营端点的准入闸门。**404 不是 403**——不让业务池用户探测出运营接口的存在。

    刻意只依赖到 ``current_claims``，不经过 ``current_tenant``：运营账号没有 tenant_members
    行，若经过 current_tenant 会被误判成"账号尚未加入任何空间"（403），把 404 语义弄错。
    """
    if not is_ops_organization(claims):
        raise NotFoundError()
    # 阶段 14 R2：运营用户被停用 → 同样 404。没有本地镜像行仍放行（运营账号未必 exchange 过）。
    ops_user = await get_user_by_casdoor_id(session, claims.sub)
    if ops_user is not None and ops_user.status != UserStatus.ACTIVE:
        raise NotFoundError()
    return claims


def require(action: Action) -> Callable[[TenantContext], Awaitable[TenantContext]]:
    """粗粒度权限闸门：``jianti_domains.identity.policy.can()`` 不通过就是 404。

    只挡 ``●``/``◐`` 与 ``○`` 的分界；``◐`` 放行之后还需要的资源级判断
    （「仅任教班级」之类）由各领域端点自己调 ``needs_resource_check()`` 补上，
    这里不做，也做不到——它需要具体的业务资源，而这一层还没查到资源。
    """

    async def _dep(ctx: Annotated[TenantContext, Depends(current_tenant)]) -> TenantContext:
        if not can(ctx.role, action):
            raise NotFoundError()
        return ctx

    return _dep
