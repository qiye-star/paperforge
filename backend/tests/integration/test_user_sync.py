"""``jianti_adapters.auth.sync.upsert_user``：打真实 Postgres 验证 ``ON CONFLICT DO UPDATE``。

这是唯一没法在 ``tests/api/`` 的内存 SQLite 里测的路径——``upsert_user`` 用
``postgresql.dialects.insert().on_conflict_do_update()``，是 Postgres 方言专属 SQL
（见 tests/api/conftest.py 的说明）。docs/rebuild/05 §5：「每次 token 交换与刷新时
upsert」，这里验证的正是这条时机约定隐含的两个性质——首次同步建行、重复同步幂等更新。
"""

from __future__ import annotations

from sqlalchemy import func, select

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.sync import get_user_by_casdoor_id, upsert_user
from jianti_adapters.db.enums import UserPool, UserStatus
from jianti_adapters.db.models import User


def _claims(**overrides: object) -> TokenClaims:
    payload: dict[str, object] = {
        "sub": "casdoor-u-1",
        "iss": "https://casdoor.test",
        "aud": "jianti-teacher",
        "iat": 0,
        "exp": 9999999999,
        "owner": "jianti-biz",
        "name": "示例教师",
        "email": "teacher@example.com",
    }
    payload.update(overrides)
    return TokenClaims.model_validate(payload)


async def test_first_sync_creates_user_row_with_correct_pool(seed) -> None:
    user = await upsert_user(seed.session, _claims())

    assert user.casdoor_id == "casdoor-u-1"
    assert user.display_name == "示例教师"
    assert user.email == "teacher@example.com"
    assert user.pool is UserPool.BIZ
    assert user.status.value == "active"


async def test_ops_organization_maps_to_ops_pool(seed) -> None:
    user = await upsert_user(seed.session, _claims(sub="casdoor-u-ops", owner="jianti-ops"))

    assert user.pool is UserPool.OPS


async def test_repeated_sync_is_idempotent_and_updates_changed_fields(seed) -> None:
    """R2 相关：pool 不能在 upsert 与实际 organization 之间漂移，这里连同姓名/邮箱一起验证。"""
    first = await upsert_user(seed.session, _claims())
    await seed.session.flush()

    second = await upsert_user(
        seed.session, _claims(name="改名后的教师", email="new-email@example.com")
    )
    await seed.session.flush()

    assert second.id == first.id, "同一个 casdoor_id 必须落在同一行，不能插出第二行"
    assert second.display_name == "改名后的教师"
    assert second.email == "new-email@example.com"

    row_count = await seed.session.scalar(
        select(func.count()).select_from(User).where(User.casdoor_id == "casdoor-u-1")
    )
    assert row_count == 1


async def test_upsert_never_touches_status_of_an_existing_row(seed) -> None:
    """本地把某个用户停用之后，他再登录一次不能被自动复活——status 只在插入时写。"""
    user = await upsert_user(seed.session, _claims())
    await seed.session.flush()
    user.status = UserStatus.DISABLED  # 模拟运营在本地把这个账号停用
    await seed.session.flush()

    await upsert_user(seed.session, _claims(name="又登录了一次"))
    await seed.session.flush()
    await seed.session.refresh(user)

    assert user.status.value == "disabled"
    assert user.display_name == "又登录了一次"


async def test_get_user_by_casdoor_id_returns_none_when_never_synced(seed) -> None:
    assert await get_user_by_casdoor_id(seed.session, "never-seen-before") is None


async def test_get_user_by_casdoor_id_finds_synced_row(seed) -> None:
    created = await upsert_user(seed.session, _claims())
    await seed.session.flush()

    found = await get_user_by_casdoor_id(seed.session, "casdoor-u-1")

    assert found is not None
    assert found.id == created.id
