"""``jianti_api.deps`` 的依赖函数直测：不经过 HTTP，直接调用依赖本身。

``current_tenant`` 是 docs/rebuild/05 §3.3 那条最重要的规则（跨租户访问返回 404）的落点，
但 05 阶段还没有任何真正声明它的业务端点可供 HTTP 层验证——``/auth/me`` 不用它，
``/platform/*`` 只用 ``require_ops``。直接调依赖函数比在测试里临时拼一个假路由更诚实：
测的就是这条规则本身，不依赖某个未来端点凑巧把它接对了。
"""

from __future__ import annotations

from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.membership import SqlMembershipPort
from jianti_api.deps import current_tenant, require
from jianti_core.errors import ForbiddenError, NotFoundError
from jianti_core.types import Role, TenantContext
from jianti_domains.identity.policy import Action

from .conftest import SeededTeacher


async def test_current_tenant_defaults_to_first_membership_when_header_omitted(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    async with session_factory() as session:
        ctx = await current_tenant(user=seeded_teacher.user, session=session, x_tenant_id=None)

    assert ctx.tenant_id == seeded_teacher.home_tenant.id
    assert ctx.role is Role.TEACHER
    assert ctx.user_id == seeded_teacher.user.id


async def test_current_tenant_accepts_own_tenant_id(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    async with session_factory() as session:
        ctx = await current_tenant(
            user=seeded_teacher.user, session=session, x_tenant_id=seeded_teacher.home_tenant.id
        )

    assert ctx.tenant_id == seeded_teacher.home_tenant.id


async def test_current_tenant_rejects_foreign_tenant_id(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    """docs/rebuild/05 §3.3 的核心验收：A 租户的用户带 B 租户的 X-Tenant-Id → 404。"""
    async with session_factory() as session:
        with pytest.raises(NotFoundError):
            await current_tenant(
                user=seeded_teacher.user, session=session, x_tenant_id=seeded_teacher.other_tenant.id
            )


async def test_current_tenant_rejects_a_tenant_id_that_does_not_exist_at_all(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    """随机 UUID（连租户都不存在）与"存在但不是我的"走的是同一个 404——不该有区分度。"""
    async with session_factory() as session:
        with pytest.raises(NotFoundError):
            await current_tenant(user=seeded_teacher.user, session=session, x_tenant_id=uuid4())


async def test_current_tenant_rejects_user_with_no_memberships(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    """有账号但没加入任何空间——403（不是 404，因为账号本身没有"越权"的问题，只是哪都没在）。"""

    class _OrphanUser:
        id = uuid4()

    async with session_factory() as session:
        with pytest.raises(ForbiddenError):
            await current_tenant(user=_OrphanUser(), session=session, x_tenant_id=None)  # type: ignore[arg-type]


async def test_membership_port_only_returns_active_memberships(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> None:
    """``SqlMembershipPort`` 本身的契约：只读有效成员关系，为 current_tenant 的判断打底。"""
    async with session_factory() as session:
        memberships = await SqlMembershipPort(session).list_for_user(seeded_teacher.user.id)

    assert [m.tenant_id for m in memberships] == [seeded_teacher.home_tenant.id]


async def test_require_denies_action_the_role_cannot_perform() -> None:
    """``require(action)`` 对 ``○`` 的格子一律 404——不管角色是谁。"""
    ctx = TenantContext(tenant_id=uuid4(), role=Role.STUDENT, user_id=uuid4())
    dep = require(Action.DOCUMENT_UPLOAD)  # 学生：○

    with pytest.raises(NotFoundError):
        await dep(ctx)


async def test_require_allows_action_the_role_can_perform() -> None:
    ctx = TenantContext(tenant_id=uuid4(), role=Role.TEACHER, user_id=uuid4())
    dep = require(Action.DOCUMENT_UPLOAD)  # 教师：●

    result = await dep(ctx)

    assert result is ctx
