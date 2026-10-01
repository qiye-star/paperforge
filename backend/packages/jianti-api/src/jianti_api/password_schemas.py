"""密码相关的请求 / 响应模型（阶段 14 R1 + 自定义密码 / 自助修改密码）。

密码规则（与前端 ``@jianti/ui`` 的 ``passwordRules`` 逐条对应）：**6～64 位，不含空白字符**，不限字符种类。
6 位是账号服务的组织级最低要求；空白字符会被 Casdoor 的设置密码接口拒绝，
所以在这里先挡掉，给出确定的 422，而不是等上游报一个看不懂的错误。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from pydantic import Field, field_validator

from jianti_api.schemas import CamelModel

PASSWORD_MIN_LENGTH = 6
PASSWORD_MAX_LENGTH = 64

NewPassword = Annotated[str, Field(min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH)]


def _reject_whitespace(value: str) -> str:
    if any(ch.isspace() for ch in value):
        raise ValueError("密码不能包含空格或其他空白字符")
    return value


class PasswordResetIn(CamelModel):
    """管理员重置时指定的新密码。

    请求体整体可省略，``newPassword`` 也可省略（``{}``）：都表示由系统生成一次性初始密码（旧行为）。
    """

    new_password: NewPassword | None = Field(default=None, repr=False)

    @field_validator("new_password")
    @classmethod
    def _no_blank(cls, value: str | None) -> str | None:
        return None if value is None else _reject_whitespace(value)


class PasswordResetOut(CamelModel):
    user_id: UUID
    initial_password: str | None = Field(
        default=None,
        repr=False,
        description="仅当请求体没有指定新密码、由系统生成时才有值（一次性明文，仅本次响应可见）；管理员自定义密码时为空。",
    )


class ChangePasswordIn(CamelModel):
    """登录用户修改自己的密码：必须提供当前密码。"""

    current_password: str = Field(min_length=1, max_length=128, repr=False)
    new_password: NewPassword = Field(repr=False)

    _no_blank = field_validator("new_password")(_reject_whitespace)


class ChangePasswordOut(CamelModel):
    changed: bool = True
