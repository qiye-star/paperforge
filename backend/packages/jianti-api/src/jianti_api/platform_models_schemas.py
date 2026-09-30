"""运营端模型池（阶段 14 B3）的请求体：重算、发现。响应体复用 ``routers/models.py``。"""

from __future__ import annotations

from datetime import date
from uuid import UUID

from pydantic import ConfigDict, Field, model_validator

from jianti_api.schemas import CamelModel
from jianti_domains.model_calls import ModelProtocol


class RepriceIn(CamelModel):
    """``from``/``to`` 为上海日历日（含两端）；都不传 = 该配置的全部用量。"""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    from_date: date | None = Field(None, alias="from")
    to_date: date | None = Field(None, alias="to")
    apply: bool = False
    max_rows: int | None = Field(None, ge=1, le=10_000_000)


class PlatformDiscoverIn(CamelModel):
    """要么带表单的 ``baseUrl``（+ ``provider``、可选 ``apiKey``），要么带已保存的 ``profileId``。

    ``profileId`` 模式下 Key 与地址都取已保存值，不接受请求体覆盖（防止把已存 Key 发去别处）。
    """

    model_config = ConfigDict(extra="forbid")
    profile_id: UUID | None = None
    preset_id: str | None = Field(None, max_length=64)
    provider: ModelProtocol | None = None
    base_url: str | None = Field(None, min_length=1)
    api_key: str | None = Field(None, min_length=1, max_length=1000)

    @model_validator(mode="after")
    def _exclusive_modes(self) -> PlatformDiscoverIn:
        if self.profile_id is not None:
            if self.base_url is not None or self.api_key is not None or self.provider is not None:
                raise ValueError("profileId 与 baseUrl/apiKey/provider 不能同时提供")
        elif self.base_url is None or self.provider is None:
            raise ValueError("需要 profileId，或同时提供 provider 与 baseUrl")
        return self
