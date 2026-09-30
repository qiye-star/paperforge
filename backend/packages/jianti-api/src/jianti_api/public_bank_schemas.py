"""平台公共题库运营端点的请求/响应模型（阶段 14 D1）：待采纳池、采纳、公共题列表 / 详情 / 编辑 / 下架。

``adoptedFromTenantName`` 只出现在这些运营端模型里——租户侧读公共题走 ``QuestionOut`` / ``BankQuestionOut``，
那里没有任何来源租户字段。
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field, model_validator

from jianti_adapters.db.enums import AnswerStatus, QuestionType
from jianti_api.pagination import PageParams
from jianti_api.question_schemas import QuestionOption, QuestionOut, TagOut
from jianti_api.routers.questions import QuestionAssetOut
from jianti_api.schemas import CamelModel
from jianti_api.trace_schemas import QuestionTraceOut
from jianti_domains.bank.public_bank import MAX_ADOPT_BATCH
from jianti_domains.taxonomy import EducationStage

STEM_PREVIEW_CHARS = 120

PublicQuestionStatus = Literal["public", "taken_down"]


class SchoolCandidateListParams(PageParams):
    tenant_id: UUID | None = None
    #: 题干关键词（子串，忽略大小写；``%``/``_`` 当字面量）。
    q: str | None = Field(default=None, max_length=100)
    subject: str | None = None
    stage: EducationStage | None = None
    #: ``true`` 只看已采纳的、``false`` 只看未采纳的；不传 = 全部。
    adopted: bool | None = None


class SchoolCandidateOut(CamelModel):
    id: UUID
    tenant_id: UUID
    tenant_name: str
    number: str
    type: QuestionType
    stem_preview: str
    answer_status: AnswerStatus
    subject: str | None
    grade: str | None
    #: 最近一次更新（共享）的时间。
    shared_at: datetime
    #: 已采纳时平台公共题的 id，未采纳为 ``null``。
    adopted_question_id: UUID | None
    #: 「文档名 · 第 N 题」。
    source_label: str | None = None


class SchoolCandidateDetailOut(QuestionOut):
    """待采纳池里一道校本题的详情（运营）：完整题目 + 来源学校 + 溯源链。"""

    tenant_id: UUID
    tenant_name: str
    subject: str | None
    grade: str | None
    adopted_question_id: UUID | None
    assets: list[QuestionAssetOut]
    trace: QuestionTraceOut


class AdoptIn(CamelModel):
    model_config = ConfigDict(extra="forbid")
    question_ids: list[UUID] = Field(min_length=1, max_length=MAX_ADOPT_BATCH)


class AdoptResultOut(CamelModel):
    source_question_id: UUID
    #: ``adopted`` 本次新采纳；``already_adopted`` 早已采纳（幂等）；``failed`` 未采纳，原因见 ``errorCode``。
    status: Literal["adopted", "already_adopted", "failed"]
    public_question_id: UUID | None
    #: ``failed`` 时的错误码：``not_found`` / ``question_not_in_bank`` / ``adopt_asset_missing`` /
    #: ``conflict``。
    error_code: str | None = None
    error_message: str | None = None


class AdoptOut(CamelModel):
    adopted: int
    already_adopted: int
    failed: int
    #: 与请求去重后的 ``questionIds`` 顺序一一对应。
    results: list[AdoptResultOut]


class PublicQuestionListParams(PageParams):
    status: PublicQuestionStatus | None = None
    q: str | None = Field(default=None, max_length=100)
    subject: str | None = None
    stage: EducationStage | None = None


class PublicQuestionOut(CamelModel):
    id: UUID
    document_id: UUID
    number: str
    type: QuestionType
    stem_preview: str
    subject: str | None
    grade: str | None
    #: ``public`` 在架；``taken_down`` 已下架（平台租户内 ``private``，已进卷的照常可用）。
    status: PublicQuestionStatus
    adopted_from_id: UUID | None
    adopted_from_tenant_id: UUID | None
    #: 来源学校（只有运营端能看到）。源题被删后为 ``null``。
    adopted_from_tenant_name: str | None
    #: 引用它的试卷条目数、作业题数（跨全部租户）。
    paper_item_count: int
    assignment_item_count: int
    adopted_at: datetime
    updated_at: datetime
    tags: list[TagOut] = Field(default_factory=list)
    #: 源题的「文档名 · 第 N 题」（源题已删为 ``null``）。
    source_label: str | None = None


class PublicQuestionDetailOut(QuestionOut):
    public_status: PublicQuestionStatus
    adopted_from_id: UUID | None
    adopted_from_tenant_id: UUID | None
    adopted_from_tenant_name: str | None
    paper_item_count: int
    assignment_item_count: int
    subject: str | None
    grade: str | None
    assets: list[QuestionAssetOut]
    trace: QuestionTraceOut


#: PATCH 里不允许显式 ``null`` 的字段（对应列 NOT NULL；``options`` 可空、``tags`` 用 ``[]`` 清空）。
_NON_NULLABLE: tuple[str, ...] = ("type", "stem", "answer", "analysis", "score", "tags")


class PublicQuestionPatchIn(CamelModel):
    """公共题的内容修正：题干 / 选项 / 答案 / 解析 / 题型 / 分值 / 标签（按名整集替换）。

    不开放题号、分节、状态——公共题恒为已通过，没有审核流程。
    """

    model_config = ConfigDict(extra="forbid")
    type: QuestionType | None = None
    stem: str | None = None
    options: list[QuestionOption] | None = None
    answer: str | None = None
    analysis: str | None = None
    score: float | None = Field(default=None, ge=0)
    tags: list[str] | None = None

    @model_validator(mode="after")
    def _reject_explicit_nulls(self) -> PublicQuestionPatchIn:
        nulls = sorted(
            name for name in _NON_NULLABLE if name in self.model_fields_set and getattr(self, name) is None
        )
        if nulls:
            raise ValueError(f"这些字段不允许为 null：{', '.join(nulls)}")
        return self


class PublicQuestionStatusOut(CamelModel):
    id: UUID
    status: PublicQuestionStatus
    #: ``false`` = 已经是目标状态（幂等），没有改动也没有记审计。
    changed: bool


__all__ = [
    "STEM_PREVIEW_CHARS",
    "AdoptIn",
    "AdoptOut",
    "AdoptResultOut",
    "PublicQuestionDetailOut",
    "PublicQuestionListParams",
    "PublicQuestionOut",
    "PublicQuestionPatchIn",
    "PublicQuestionStatus",
    "PublicQuestionStatusOut",
    "SchoolCandidateDetailOut",
    "SchoolCandidateListParams",
    "SchoolCandidateOut",
]
