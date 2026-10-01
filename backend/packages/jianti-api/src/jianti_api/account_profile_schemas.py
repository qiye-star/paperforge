"""账号资料（邮箱 / 显示名）修改的请求 / 响应模型：运营改任一用户、校管 / 教师改学生邮箱。"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from pydantic import ConfigDict, Field, field_validator, model_validator

from jianti_api.schemas import CamelModel
from jianti_domains.identity.accounts import PLACEHOLDER_EMAIL_DOMAIN, is_placeholder_email

EMAIL_PATTERN = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"

Email = Annotated[str, Field(min_length=3, max_length=254, pattern=EMAIL_PATTERN)]


def _clean_email(value: str | None) -> str | None:
    if value is None:
        return None
    if is_placeholder_email(value):
        raise ValueError(f"不能使用 @{PLACEHOLDER_EMAIL_DOMAIN} 邮箱（那是系统占位用的）")
    return value.strip()


class StudentEmailIn(CamelModel):
    """``email`` 必须出现在请求体里：给邮箱 = 绑定，``null`` = 解绑（换回系统占位邮箱）。"""

    model_config = ConfigDict(extra="forbid")
    email: Email | None

    _clean = field_validator("email")(_clean_email)


class StudentEmailOut(CamelModel):
    user_id: UUID
    #: 真实邮箱；解绑后（系统占位邮箱）为 ``None``。
    email: str | None


class PlatformUserUpdateIn(CamelModel):
    """运营修改用户资料：两个字段都是可选的，至少给一个。"""

    model_config = ConfigDict(extra="forbid")
    display_name: Annotated[str, Field(min_length=1, max_length=100)] | None = None
    email: Email | None = None

    _clean = field_validator("email")(_clean_email)

    @field_validator("display_name")
    @classmethod
    def _strip_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("名称不能为空")
        return stripped

    @model_validator(mode="after")
    def _something_to_change(self) -> PlatformUserUpdateIn:
        if self.display_name is None and self.email is None:
            raise ValueError("至少修改一项：显示名或邮箱")
        return self


class PlatformUserUpdateOut(CamelModel):
    id: UUID
    email: str | None
    display_name: str
