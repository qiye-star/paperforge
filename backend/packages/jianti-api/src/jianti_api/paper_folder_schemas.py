"""``/paper-folders`` 的请求/响应模型（docs/plan/12 Task 3）。

独立成一个模块而不是塞进 ``routers/papers.py``（那个文件当前有个占位的 ``PaperFolderOut``，
Task 2 会重写它）——两个任务并行开发，为避免 OpenAPI 具名 schema 撞名（``PaperFolderOut`` 被
两处各自定义一遍，FastAPI 会把其中一个改写成前缀长名，导致生成的前端 TS 类型分裂成两个），
这里单独定义一份，``routers/paper_folders.py`` 只从这里 import。若 rebase 到 Task 2 的分支后
仍然撞名，按 brief 的裁定：只保留这一份，改 ``routers/papers.py`` 从这里 import（见任务报告）。
"""

from __future__ import annotations

from uuid import UUID

from pydantic import ConfigDict

from jianti_api.schemas import CamelModel


class PaperFolderOut(CamelModel):
    id: UUID
    parent_id: UUID | None
    name: str
    #: 直属这个文件夹的试卷数（不区分状态——``papers`` 表本身没有状态列）。
    paper_count: int


class PaperFolderCreateIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    parent_id: UUID | None = None


class PaperFolderUpdateIn(CamelModel):
    """``name``/``parent_id`` 都可选——只传其中一个就只改那一项。区分「``parentId`` 缺省」与

    「显式 ``null``」靠端点里读 ``model_fields_set``，不能只看这个字段的值（两种情况这里都是
    ``None``），与 ``jianti_api.routers.question_folders.QuestionFolderUpdateRequest`` 同一个理由。
    """

    model_config = ConfigDict(extra="forbid")
    name: str | None = None
    parent_id: UUID | None = None
