"""重置账号密码（阶段 14 R1，决策 53）：解析 Casdoor 用户名 + 调管理接口设置新密码。

解析顺序：先按 ``users.casdoor_id``（token 的 ``sub``）查 Casdoor 用户，查不到再按邮箱查；
两条都没有命中 → ``UserNotResettableError``（422）。命中后还要核对 ``casdoor_id`` 一致，
避免同邮箱的另一个账号被误改。新密码只经返回值交给调用方，本模块不记日志、不落库。
"""

from __future__ import annotations

from jianti_core.errors import UserNotResettableError
from jianti_domains.identity.invitations import generate_initial_password
from jianti_domains.identity.ports import CasdoorAdminPort


async def resolve_casdoor_username(
    casdoor: CasdoorAdminPort, *, organization: str, casdoor_id: str, email: str | None
) -> str | None:
    ref = await casdoor.find_user_by_id(organization, casdoor_id)
    if ref is not None:
        return ref.username
    if email:
        ref = await casdoor.find_user_by_email(organization, email)
        if ref is not None and ref.casdoor_id == casdoor_id:
            return ref.username
    return None


async def reset_password(
    casdoor: CasdoorAdminPort,
    *,
    organization: str,
    casdoor_id: str,
    email: str | None,
    new_password: str | None = None,
) -> str:
    """成功返回实际设置的密码；未配置管理凭据 / 上游失败由端口抛类型化错误。

    ``new_password`` 为空 → 系统生成一次性初始密码（调用方要把它交给管理员，只显示一次）；
    不为空 → 管理员自定义的密码，调用方**不要**再把它回显给任何人。
    """
    username = await resolve_casdoor_username(
        casdoor, organization=organization, casdoor_id=casdoor_id, email=email
    )
    if username is None:
        raise UserNotResettableError()
    password = new_password if new_password is not None else generate_initial_password()
    await casdoor.set_password(organization=organization, username=username, new_password=password)
    return password
