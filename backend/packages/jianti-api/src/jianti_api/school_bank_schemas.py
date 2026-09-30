"""校本库端点的请求/响应模型（阶段 14 C3）：教师共享 / 取消共享、校管列表 / 详情 / 下架、贡献统计。"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field

from jianti_adapters.db.enums import QuestionType
from jianti_api.question_schemas import QuestionOut, TagOut
from jianti_api.routers.questions import QuestionAssetOut
from jianti_api.schemas import CamelModel
from jianti_api.trace_schemas import QuestionTraceOut

#: 批量共享 / 下架一次最多的题数。
MAX_BATCH = 200
STEM_PREVIEW_CHARS = 120


class SetVisibilityIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    question_ids: list[UUID] = Field(min_length=1, max_length=MAX_BATCH)
    visibility: Literal["school", "private"]


class SetVisibilityOut(CamelModel):
    #: 真正改了可见性的题数（已经是目标状态的、以及只是被点名的不算）。
    updated: int
    #: 命中的全部题（请求点名的 + 展开出的、调用方自己创建的合并组成员），已是目标状态。
    items: list[QuestionOut]


class TakedownIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    question_ids: list[UUID] = Field(min_length=1, max_length=MAX_BATCH)
    reason: str | None = Field(default=None, max_length=500)


class TakedownOut(CamelModel):
    taken_down: int
    question_ids: list[UUID]


class SchoolQuestionOut(CamelModel):
    id: UUID
    document_id: UUID
    number: str
    type: QuestionType
    stem_preview: str
    creator_id: UUID | None
    creator_name: str | None
    #: 最近一次共享的时间（``questions.updated_at``）。
    shared_at: datetime
    subject: str | None
    grade: str | None
    tags: list[TagOut] = Field(default_factory=list)
    #: 「文档名 · 第 N 题」。
    source_label: str | None = None


class SchoolQuestionDetailOut(QuestionOut):
    creator_id: UUID | None
    creator_name: str | None
    shared_at: datetime
    subject: str | None
    grade: str | None
    assets: list[QuestionAssetOut] = Field(default_factory=list)
    #: 溯源链（只含本校信息）。
    trace: QuestionTraceOut


class ContributionOut(CamelModel):
    user_id: UUID
    display_name: str
    #: 本人创建、当前在校本库里的卡片数。
    shared_count: int
    #: 本人创建、已入库的卡片数（含未共享的）。
    approved_count: int


class ContributionsOut(CamelModel):
    items: list[ContributionOut]
