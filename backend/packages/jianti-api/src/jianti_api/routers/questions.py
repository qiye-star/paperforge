"""``/questions``：题库检索、题目详情、变式（本阶段只落地检索与详情，其余见 docs/rebuild/06 §五）。

**字面量路径必须声明在 ``/{question_id}`` 之前**——FastAPI 0.141 按声明顺序匹配，
``GET /questions/approved`` 排在参数路由后面会被 ``/questions/{question_id}`` 先吃掉，
返回一个误导性的 422（uuid_parsing）而不是命中真正的处理器。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Annotated, Any, Final
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field, model_validator
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import InstrumentedAttribute

from jianti_adapters.db.enums import AnswerStatus, QuestionStatus, QuestionType, QuestionVisibility
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_adapters.db.models.ingestion import DocumentSection
from jianti_adapters.db.repository import TenantRepository
from jianti_api.deps import get_session, require
from jianti_api.pagination import Page, PageParams, Pagination, SortKey, parse_sort
from jianti_api.schemas import CamelModel
from jianti_core.errors import (
    DuplicateQuestionNumberError,
    NotFoundError,
    NotImplementedYetError,
)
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


class TagOut(CamelModel):
    """题目标签的最小投影。``tag_catalog`` 是另一件事（按学科/学段的候选目录），

    与这里的 ``tags`` 不是同一张表——本文件只读 ``tags``/``question_tags``，从不写
    ``tag_catalog``。
    """

    id: UUID
    name: str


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
    #: 默认空列表而不是必填——``Question`` 模型上没有到 ``question_tags`` 的 ORM
    #: relationship（本阶段不允许改模型），所以不存在能直接 ``model_validate`` 出来的
    #: ``tags`` 属性；读取路径由 ``_question_out()`` 显式补上（见下方标签加载一节）。
    tags: list[TagOut] = Field(default_factory=list)


async def _load_tags_for_questions(
    session: AsyncSession, question_ids: Sequence[UUID]
) -> dict[UUID, list[TagOut]]:
    """一次查询取回一批题目的标签，按 ``question_id`` 分组。

    **显式 join 而不是 ``selectinload``**：``Question`` 上没有 ``tags`` relationship
    （加它要改 ``jianti_adapters`` 的模型，不在本任务范围内），``selectinload`` 无从下手。
    这里用一条 ``question_tags ⋈ tags`` 的 join 把整页题目的标签一次拉回、在 Python 里
    按题目分组——``GET /questions`` 因此是 2 条 SQL（题目页 + 这一条），不是 N+1。
    ``GET /questions/{id}`` 传单元素列表，同样是 1 条额外查询。
    """
    if not question_ids:
        return {}
    stmt = (
        select(QuestionTag.question_id, Tag.id, Tag.name)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(QuestionTag.question_id.in_(list(question_ids)))
        .order_by(Tag.name, Tag.id)
    )
    grouped: dict[UUID, list[TagOut]] = {}
    for question_id, tag_id, name in (await session.execute(stmt)).all():
        grouped.setdefault(question_id, []).append(TagOut(id=tag_id, name=name))
    return grouped


def _question_out(question: Question, tags: list[TagOut]) -> QuestionOut:
    """``QuestionOut.model_validate`` + 注入标签——``model_copy(update=...)`` 不重跑校验，

    传进去的已经是 ``TagOut`` 实例，与 ``tags`` 字段的声明类型一致。
    """
    return QuestionOut.model_validate(question).model_copy(update={"tags": tags})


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

    tags_by_question = await _load_tags_for_questions(session, [row.id for row in rows])
    return Page[QuestionOut](
        items=[_question_out(row, tags_by_question.get(row.id, [])) for row in rows],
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
    tags = (await _load_tags_for_questions(session, [question.id])).get(question.id, [])
    return _question_out(question, tags)


async def load_document_section(
    session: AsyncSession, ctx: TenantContext, *, section_id: UUID, document_id: UUID
) -> DocumentSection | None:
    """按 ``id`` + ``document_id`` + ``tenant_id`` 取一个分节，三条件缺一不可。

    PATCH 题目与手动插题都要用它：``sectionId`` 只由客户端给出，如果不校验它确实属于
    当前租户的这份文档，就能把一道题挂到别的租户/别的文档的分节上——那既越权，又会把
    ``(document_id, section_id, number)`` 唯一索引写成一个跨文档的无意义组合
    （``questions.section_id`` 的唯一约束只保证"这份文档里这个节这个号唯一"，
    并不保证 ``section_id`` 属于 ``document_id``）。不属于一律 404，不是 403。
    """
    return (
        await session.execute(
            select(DocumentSection).where(
                DocumentSection.id == section_id,
                DocumentSection.document_id == document_id,
                DocumentSection.tenant_id == ctx.tenant_id,
            )
        )
    ).scalar_one_or_none()


async def question_number_taken(
    session: AsyncSession,
    *,
    document_id: UUID,
    section_id: UUID,
    number: str,
    exclude_id: UUID | None = None,
) -> bool:
    """``(document_id, section_id, number)`` 上是否已有另一道题——``LIMIT 1`` 存在性查询。
    """
    stmt = select(Question.id).where(
        Question.document_id == document_id,
        Question.section_id == section_id,
        Question.number == number,
    )
    if exclude_id is not None:
        stmt = stmt.where(Question.id != exclude_id)
    return (await session.execute(stmt.limit(1))).first() is not None


#: PATCH 里不允许显式传 ``null`` 的字段——它们对应的列都是 NOT NULL（``options`` 是唯一
#: 可空的那一个，见 ``QuestionPatchRequest``）。缺失（未出现在请求体里）与显式 ``null``
#: 必须区分开：缺失 = 不动，显式 ``null`` 写 NOT NULL 列会在 flush 时炸成一个 500。
_NON_NULLABLE_PATCH_FIELDS: Final = (
    "number",
    "type",
    "stem",
    "answer",
    "analysis",
    "score",
    "section_id",
    "status",
    "tag_ids",
)


class QuestionPatchRequest(CamelModel):
    """``PATCH /questions/{id}`` 的请求体——docs/rebuild/10 §1.2「题目编辑」。

    全部字段可省略；``model_fields_set`` 是唯一判定"这个字段到底有没有出现在请求体里"
    的依据（``model_dump(exclude_unset=True)`` 同理），因此显式 ``null`` 与省略在可空字段
    （``options``）上是两种不同的语义：前者清空、后者不动。NOT NULL 的那些字段显式传
    ``null`` 由下面的校验器直接 422 拒绝，而不是把一个注定失败的写入拖到 flush。
    """

    model_config = ConfigDict(extra="forbid")
    number: str | None = None
    type: QuestionType | None = None
    stem: str | None = None
    options: list[QuestionOption] | None = None
    answer: str | None = None
    analysis: str | None = None
    score: float | None = None
    section_id: UUID | None = None
    status: QuestionStatus | None = None
    tag_ids: list[UUID] | None = None

    @model_validator(mode="after")
    def _reject_explicit_nulls(self) -> QuestionPatchRequest:
        nulls = sorted(
            name
            for name in _NON_NULLABLE_PATCH_FIELDS
            if name in self.model_fields_set and getattr(self, name) is None
        )
        if nulls:
            raise ValueError(f"这些字段不允许为 null：{', '.join(nulls)}")
        return self


@router.patch(
    "/{question_id}",
    response_model=QuestionOut,
    operation_id="patchQuestion",
    summary="编辑题目字段（局部更新；status=approved 清除 needs_human_review）",
)
async def patch_question(
    question_id: UUID,
    payload: QuestionPatchRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionOut:
    """局部更新一道题——docs/rebuild/10 §1.2「题目编辑」。

    三条要点：

    1. **真正局部**：只写 ``model_dump(exclude_unset=True)`` 里出现的字段，省略的一律不动。
    2. **``status=approved`` 清标记**：领域不变量（docs/rebuild/04）是二者互斥，所以显式置
       ``approved`` 时把 ``needs_human_review`` 置假；其余状态不动它（可能是 pending 的
       一道本来就没标记的题）。
    3. **题号/分节变更重校验唯一性**：先做一次"先查后改"的预检给出干净的 409，再用
       SAVEPOINT 包住 flush、捕获 ``IntegrityError`` 后回查一次——两个并发请求都读了
       "不存在"、又都写进去的窗口由数据库唯一约束兜住，抢输的那个同样翻译成
       ``duplicate_question_number``，不会冒成 500（与 ``create_document`` 的
       INSERT-then-catch 同一形状）。

    ``tagIds`` 是**整集替换**：请求里给的每个 id 都必须是本租户的标签，否则 404（不静默
    丢弃无效 id——那会让客户端以为标签保存成功了）。空列表 = 清空标签。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()

    updates = payload.model_dump(exclude_unset=True)

    # 先把下面还要用到的 `question` 列值取成局部变量：``nested.rollback()`` 会把该对象
    # 所有已加载属性 expire 掉，之后在 except 分支里再读 `question.document_id` 会触发一次
    # **隐式刷新**——目标是同一张表的 SELECT，但发生在 async session 的同步属性访问里，
    # 结果是 ``MissingGreenlet``（一个 500），而不是我们想抛的 409。实测踩到过。
    question_id_value = question.id
    document_id = question.document_id

    new_section_id = question.section_id
    if "section_id" in updates:
        # 显式 null 已被校验器挡掉，这里的值必然是 UUID；分节必须属于本题所在文档。
        candidate_section_id: UUID = updates["section_id"]
        section = await load_document_section(
            session, ctx, section_id=candidate_section_id, document_id=document_id
        )
        if section is None:
            raise NotFoundError()
        new_section_id = candidate_section_id
    new_number: str = updates.get("number", question.number)

    if "number" in updates or "section_id" in updates:
        if await question_number_taken(
            session,
            document_id=document_id,
            section_id=new_section_id,
            number=new_number,
            exclude_id=question_id_value,
        ):
            raise DuplicateQuestionNumberError()

    new_tag_ids: list[UUID] | None = None
    if "tag_ids" in updates:
        # 去重但保序：客户端传重复 id 不该在 question_tags 上撞主键。
        requested_tag_ids = list(dict.fromkeys(updates["tag_ids"] or []))
        if requested_tag_ids:
            found_tag_ids = set(
                (
                    await session.execute(
                        select(Tag.id).where(
                            Tag.tenant_id == ctx.tenant_id, Tag.id.in_(requested_tag_ids)
                        )
                    )
                )
                .scalars()
                .all()
            )
            if any(tag_id not in found_tag_ids for tag_id in requested_tag_ids):
                raise NotFoundError("标签不存在或不属于当前租户")
        new_tag_ids = requested_tag_ids

    # SAVEPOINT 要在写入之前就开好：``begin_nested()`` 会先把当前 pending 状态 flush 一次，
    # 若等到赋值之后再开，那次隐式 flush 就落在 try 之外，IntegrityError 会直接冒成 500。
    nested = await session.begin_nested()
    try:
        for field, value in updates.items():
            if field == "tag_ids":
                continue
            if field == "options":
                # options 是可空列，显式 null 即清空；列表里的 QuestionOption 由
                # model_dump 落成 [{key, content}]，与 ORDERED_JSON 的既有存法一致。
                question.options = value
                continue
            setattr(question, field, value)

        if "status" in updates and updates["status"] == QuestionStatus.APPROVED:
            question.needs_human_review = False

        if new_tag_ids is not None:
            existing_links = (
                (
                    await session.execute(
                        select(QuestionTag).where(QuestionTag.question_id == question_id_value)
                    )
                )
                .scalars()
                .all()
            )
            existing_by_tag_id = {link.tag_id: link for link in existing_links}
            wanted = set(new_tag_ids)
            for tag_id in new_tag_ids:
                if tag_id not in existing_by_tag_id:
                    session.add(
                        QuestionTag(
                            tenant_id=ctx.tenant_id,
                            question_id=question_id_value,
                            tag_id=tag_id,
                        )
                    )
            for tag_id, link in existing_by_tag_id.items():
                if tag_id not in wanted:
                    await session.delete(link)

        await session.flush()
    except IntegrityError:
        await nested.rollback()
        # 回查为空说明撞的不是题号唯一约束——原样抛出，不冒认。
        if await question_number_taken(
            session,
            document_id=document_id,
            section_id=new_section_id,
            number=new_number,
            exclude_id=question_id_value,
        ):
            raise DuplicateQuestionNumberError() from None
        raise
    await nested.commit()

    tags = (await _load_tags_for_questions(session, [question_id_value])).get(
        question_id_value, []
    )
    return _question_out(question, tags)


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
