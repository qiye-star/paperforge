"""``/questions``：题库检索、题目详情、变式（本阶段只落地检索与详情，其余见 docs/rebuild/06 §五）。

**字面量路径必须声明在 ``/{question_id}`` 之前**——FastAPI 0.141 按声明顺序匹配，
``GET /questions/approved`` 排在参数路由后面会被 ``/questions/{question_id}`` 先吃掉，
返回一个误导性的 422（uuid_parsing）而不是命中真正的处理器。
"""

from __future__ import annotations

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import InstrumentedAttribute

from jianti_adapters.db.enums import AnswerStatus, QuestionStatus, QuestionType, QuestionVisibility
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.repository import TenantRepository
from jianti_api.deps import get_session, require
from jianti_api.pagination import Page, PageParams, Pagination, SortKey, parse_sort
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotFoundError, NotImplementedYetError
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(prefix="/questions", tags=["questions"])


class QuestionOption(CamelModel):
    key: str
    content: str


class BBox(CamelModel):
    x: float
    y: float
    width: float
    height: float


class QuestionOut(CamelModel):
    id: UUID
    document_id: UUID
    section_id: UUID
    number: str
    type: QuestionType
    stem: str
    options: list[QuestionOption] | None
    answer: str
    analysis: str
    answer_status: AnswerStatus
    page_number: int
    bbox: BBox
    status: QuestionStatus
    needs_human_review: bool | None
    confidence: float
    #: Question.score 是 Numeric(6,2)，ORM 层读出来是 Decimal——CamelModel 的
    #: from_attributes 校验会把它强转成 float，schema 里因此是纯 number 而不是
    #: `number | string`（Pydantic 序列化 Decimal 会退化成字符串，见执行记录）。
    score: float
    visibility: QuestionVisibility
    folder_id: UUID | None


class _QuestionRepository(TenantRepository[Question]):
    model = Question


_SORT_COLUMNS: dict[str, InstrumentedAttribute[Any]] = {
    "updatedAt": Question.updated_at,
    "createdAt": Question.created_at,
    "number": Question.number,
    "id": Question.id,
}
_SORT_ALLOWED = frozenset(_SORT_COLUMNS) - {"id"}  # id 由 parse_sort 自动追加，不需要放进白名单


class QuestionListParams(PageParams):
    status: QuestionStatus | None = None


@router.get("", response_model=Page[QuestionOut], operation_id="listQuestions", summary="检索题库")
async def list_questions(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
    session: Annotated[AsyncSession, Depends(get_session)],
    params: Annotated[QuestionListParams, Query()],
) -> Page[QuestionOut]:
    """分页行为相对旧系统是故意的破坏性变更：``lib/question-repository.ts`` 的

    ``searchApprovedQuestions`` 对超出上限的 ``pageSize`` 是 ``Math.min(100, ...)`` 静默
    截断、返回 200；这里改成 422，客户端不会误以为自己拿到了完整的一页。
    """
    sort_keys = parse_sort(
        params.sort,
        allowed=_SORT_ALLOWED,
        default=(SortKey(field="updatedAt", descending=True),),
    )

    filters = [Question.tenant_id == ctx.tenant_id]
    if params.status is not None:
        filters.append(Question.status == params.status)

    count_stmt = select(func.count()).select_from(Question).where(*filters)
    total = (await session.execute(count_stmt)).scalar_one()

    stmt = select(Question).where(*filters)
    for key in sort_keys:
        column = _SORT_COLUMNS[key.field]
        stmt = stmt.order_by(column.desc() if key.descending else column.asc())
    stmt = stmt.offset((params.page - 1) * params.page_size).limit(params.page_size)
    rows = (await session.execute(stmt)).scalars().all()

    return Page[QuestionOut](
        items=[QuestionOut.model_validate(row) for row in rows],
        pagination=Pagination.build(params, total=total),
    )


@router.get(
    "/approved",
    response_model=list[QuestionOut],
    operation_id="listApprovedQuestions",
    summary="组卷用的全量已审题目（契约占位，实现见 11）",
)
async def list_approved_questions(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
) -> list[QuestionOut]:
    raise NotImplementedYetError(stage="11")


@router.get(
    "/{question_id}", response_model=QuestionOut, operation_id="getQuestion", summary="题目详情"
)
async def get_question(
    question_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionOut:
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    return QuestionOut.model_validate(question)


class BatchDeleteQuestionsRequest(CamelModel):
    #: 旧系统 lib/question-bulk-actions.ts 的上限：一次最多删除 500 道题。
    ids: list[UUID] = Field(min_length=1, max_length=500)


class BatchDeleteResult(CamelModel):
    deleted: int
    file_cleanup_failures: int


@router.post(
    "/batch-delete",
    response_model=BatchDeleteResult,
    operation_id="batchDeleteQuestions",
    summary="批量删除题目（契约占位，实现见 11；取代旧系统 DELETE /api/questions 携带 JSON body）",
)
async def batch_delete_questions(
    payload: BatchDeleteQuestionsRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_DELETE))],
) -> BatchDeleteResult:
    raise NotImplementedYetError(stage="11")
