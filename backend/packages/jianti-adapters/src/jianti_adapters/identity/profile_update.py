"""修改账号资料（邮箱 / 显示名）：账号服务是事实来源，本地 ``users`` 只是镜像。

用户每次登录都会用 token 里的 ``email`` / 显示名覆盖本地镜像（``auth.sync.upsert_user``），
所以**必须先改 Casdoor**，再改本地——只改本地的话，下次登录就被改回去了。顺序固定：

1. 解析 Casdoor 用户名（按 ``sub``，查不到再按邮箱）；找不到 → 422 ``user_not_resettable``；
2. 邮箱唯一性：账号服务同组织里不能有别人用，本地同池里也不能有别人用 → 409 ``email_taken``；
3. 调 Casdoor 更新；成功后才改本地镜像。

未配置管理凭据 → 503、上游失败 → 502，两者都发生在改本地之前，本地什么都不留。
"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.identity import User
from jianti_adapters.identity.password_reset import resolve_casdoor_username
from jianti_core.errors import EmailTakenError, UserNotResettableError
from jianti_domains.identity.accounts import placeholder_email
from jianti_domains.identity.ports import CasdoorAdminPort


async def update_user_profile(
    session: AsyncSession,
    casdoor: CasdoorAdminPort,
    *,
    user: User,
    organization: str,
    email: str | None = None,
    display_name: str | None = None,
    reset_to_placeholder_email: bool = False,
) -> None:
    """``email`` / ``display_name`` 为 ``None`` = 不改。``reset_to_placeholder_email`` = 解绑邮箱，

    换回 ``{用户名}@student.invalid`` 占位邮箱（学生账号用；与 ``email`` 互斥）。
    """
    username = await resolve_casdoor_username(
        casdoor, organization=organization, casdoor_id=user.casdoor_id, email=user.email
    )
    if username is None:
        raise UserNotResettableError("找不到该用户在账号服务中的账号，无法修改资料")

    new_email = placeholder_email(username) if reset_to_placeholder_email else email
    if new_email is not None:
        found = await casdoor.find_user_by_email(organization, new_email)
        if found is not None and found.casdoor_id != user.casdoor_id:
            raise EmailTakenError()
        clash = (
            await session.execute(
                select(User.id).where(
                    func.lower(User.email) == new_email.lower(), User.pool == user.pool, User.id != user.id
                )
            )
        ).first()
        if clash is not None:
            raise EmailTakenError()

    await casdoor.update_user(
        organization=organization, username=username, email=new_email, display_name=display_name
    )
    if new_email is not None:
        user.email = new_email
    if display_name is not None:
        user.display_name = display_name
    await session.flush()
