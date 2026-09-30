"""重置密码的响应模型（阶段 14 R1）。``initialPassword`` 是文档化的一次性明文，只出现在这里。"""

from __future__ import annotations

from uuid import UUID

from pydantic import Field

from jianti_api.schemas import CamelModel


class PasswordResetOut(CamelModel):
    user_id: UUID
    initial_password: str = Field(repr=False, description="新的一次性初始密码，仅本次响应可见")
