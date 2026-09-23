"""把 Casdoor 用户镜像进本地 ``users`` 表。

docs/rebuild/05 §5：**Casdoor 是身份的唯一真相源**，本地表只是镜像，用途只有两个——
给业务表做外键（``created_by``、``tenant_members.user_id``）和显示名字。

同步时机：**每次 token 交换与刷新时 upsert**，不做定时全量同步。理由是显而易见的那个——
定时同步要处理「用户在 Casdoor 改了名但还没轮到同步」的窗口期，而登录时同步没有窗口期，
且天然只同步真正在用的账号。

**不镜像密码、手机号等敏感字段。** users 表本身也没有这些列（见 db/models/identity.py），
所以这条约束是结构性的，不靠自觉。
"""

from __future__ import annotations

from uuid import UUID, uuid4

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.verify import is_ops_organization
from jianti_adapters.db.enums import UserPool, UserStatus
from jianti_adapters.db.models.identity import User
from jianti_core.time import now


async def upsert_user_row(
    session: AsyncSession, *, casdoor_id: str, email: str | None, display_name: str, pool: UserPool
) -> User:
    """按 ``casdoor_id`` upsert 的底层实现，不关心调用方是怎么拿到这几个字段的。

    ``upsert_user()``（下面）从一份**已验签**的 token 里取这些字段——这是生产路径唯一
    合法的来源。``jianti_adapters.admin.seed_demo`` 是另一个合法调用方：开发环境里
    操作者已经通过一次真实 OIDC 登录拿到了 Casdoor 分配的真实 ``casdoor_id``，只是没有
    完整的 token claims（不该为了复用这个函数去伪造一份假 iss/aud/exp）。两者共享这一份
    ON CONFLICT 逻辑，不要各写一遍。

    用 ``ON CONFLICT`` 而不是「先 SELECT 再 INSERT/UPDATE」：后者在两个标签页同时登录时
    会撞 ``uq_users_casdoor_id`` 报错——这类竞态在登录路径上并不罕见（用户刷新页面、
    前端并发调 refresh）。

    ``status`` 只在**插入**时写 active：本地把某人停用了（将来 14 阶段的运营操作），
    不能因为他又登录了一次就自动复活。这也是 ``on_conflict_do_update`` 的 set 里
    不含 status 的原因。
    """
    timestamp = now()

    stmt = (
        pg_insert(User)
        .values(
            id=uuid4(),
            casdoor_id=casdoor_id,
            email=email,
            display_name=display_name,
            pool=pool,
            status=UserStatus.ACTIVE,
            created_at=timestamp,
            updated_at=timestamp,
        )
        .on_conflict_do_update(
            index_elements=[User.casdoor_id],
            set_={
                "email": email,
                "display_name": display_name,
                # pool 也跟着更新：同一个 casdoor_id 理论上不会换组织，但万一换了，
                # 镜像必须跟上——pool 跟 organization 分叉是 R2 最隐蔽的失效方式。
                "pool": pool,
                "updated_at": timestamp,
            },
        )
        .returning(User)
        # 没有这个选项，冲突分支命中时 SQLAlchemy 的身份映射会原样返回会话里
        # **已经加载过的那个旧对象**，不会用 RETURNING 回来的新值覆盖它的属性——
        # 数据库那一行确实更新了，但调用方拿到的 Python 对象还是改名前的数据。
        # 只有当同一个会话里此前已经查过这个用户时才会踩中（比如同一次请求里
        # current_user 先查过一次），所以本地簇测（SQLite）测不出这条，
        # 必须靠 tests/integration/test_user_sync.py 打真实 Postgres 才会暴露。
        .execution_options(populate_existing=True)
    )
    result = await session.execute(stmt)
    return result.scalar_one()


async def upsert_user(session: AsyncSession, claims: TokenClaims) -> User:
    """从一份已验签的 token claims 同步用户——生产路径唯一入口。"""
    pool = UserPool.OPS if is_ops_organization(claims) else UserPool.BIZ
    return await upsert_user_row(
        session,
        casdoor_id=claims.sub,
        email=claims.email,
        display_name=claims.resolved_display_name,
        pool=pool,
    )


async def get_user_by_casdoor_id(session: AsyncSession, casdoor_id: str) -> User | None:
    return (await session.execute(select(User).where(User.casdoor_id == casdoor_id))).scalar_one_or_none()


async def get_user(session: AsyncSession, user_id: UUID) -> User | None:
    return await session.get(User, user_id)
