"""请求/响应模型的公共基类。

backend/CLAUDE.md 的硬规则：**出入参一律 camelCase，前端不做转换**。``populate_by_name=True``
让服务端代码仍然用 Python 惯用的 snake_case 构造模型（``UserOut(display_name=...)``），
序列化到 JSON 时才转成 camelCase；反过来，接收请求体时两种写法都认，便于测试直接传 snake_case。
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel


class CamelModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, from_attributes=True)
