"""``/questions``：题库检索、题目详情、题目图片资产（本阶段落地这三块；变式与
批量删除见 docs/rebuild/06 §五、11）。

**字面量路径必须声明在 ``/{question_id}`` 之前**——FastAPI 0.141 按声明顺序匹配，
``GET /questions/approved`` 排在参数路由后面会被 ``/questions/{question_id}`` 先吃掉，
返回一个误导性的 422（uuid_parsing）而不是命中真正的处理器。

**题目图片资产**（``/{question_id}/assets``，docs/rebuild/10 §2.4d）是"打散/重建几何
归组"的服务端对应物：没有持久化的分组实体，教师删掉不认同的资产、再逐个重新创建
（实施计划 §3.7）。创建走 ``ImageCropPort``，响应里的 ``imageUrl`` 每次现场签。
"""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Sequence
from datetime import datetime
from typing import Annotated, Any, Final
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field, field_validator, model_validator
from sqlalchemy import and_, delete, exists, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.orm.attributes import InstrumentedAttribute

from jianti_adapters.bank.bulk import expand_to_groups
from jianti_adapters.bank.folder_repository import FolderRepository
from jianti_adapters.bank.question_groups import (
    LeaveReason,
    Provenance,
    SourceRow,
    enter_bank_for_question,
    leave_group,
    load_provenance,
    opt_out,
    set_main,
)
from jianti_adapters.db.enums import (
    AnswerSource,
    AnswerStatus,
    AssetKind,
    AssetRole,
    AssetSource,
    ContentKind,
    ExtractionAgreement,
    ExtractionVariantSource,
    QuestionStatus,
    QuestionType,
    QuestionVisibility,
    RegionPart,
    RegionSource,
    TagSource,
)
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionMergeGroup,
    QuestionRegion,
    QuestionTag,
    QuestionTagSuggestion,
    Tag,
)
from jianti_adapters.db.models.ingestion import Document, DocumentImage, DocumentSection
from jianti_adapters.db.models.ingestion import Page as PageRow
from jianti_adapters.db.repository import TenantRepository
from jianti_adapters.ingestion.cropper import PillowCropper
from jianti_adapters.ingestion.repository import UNDECIDED_LOOSE_IMAGE
from jianti_adapters.models.registry import resolve_profile
from jianti_api.deps import get_session, model, require, storage
from jianti_api.files_acl import sign_download_urls
from jianti_api.pagination import Page, PageParams, Pagination, SortKey, parse_sort
from jianti_api.schemas import CamelModel
from jianti_core.errors import (
    ConflictError,
    DuplicateQuestionNumberError,
    EmptyModelResponseError,
    ImageUndecodableError,
    InvalidStorageKeyError,
    JiantiError,
    ModelTimeoutError,
    NotFoundError,
    NotImplementedYetError,
    PayloadTooLargeError,
    QuestionReferencedError,
    StorageObjectMissingError,
    ValidationError,
)
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.bank.access import can_delete_question
from jianti_domains.identity.policy import Action
from jianti_domains.ingestion.crossvalidate import compare_question
from jianti_domains.ingestion.normalize import (
    _validated_box,
    normalize_question,
    safe_extraction_box,
)
from jianti_domains.ingestion.parse_result_json import (
    deserialize_parsed_question,
    serialize_parsed_question,
)
from jianti_domains.ingestion.ports import CropResult, ImageCropPort, PercentBox
from jianti_domains.ingestion.prompts import SYSTEM_PROMPT, build_user_text, page_label
from jianti_domains.ingestion.stream_parser import ExtractionStreamParser, QuestionRecord
from jianti_domains.model_calls import ModelCallRequest, ModelImage, UsageContext, UsagePurpose
from jianti_domains.ports import ModelPort, StoragePort
from jianti_domains.storage_keys import (
    LIMITS,
    DocumentKey,
    Purpose,
    bucket_for,
    crop_key,
    parse_key,
)

router = APIRouter(prefix="/questions", tags=["questions"])


class QuestionOption(CamelModel):
    key: str
    content: str


class BBox(CamelModel):
    x: float
    y: float
    width: float
    height: float


# ``QuestionRegionOut`` 定义在本文件而不是 ``documents.py``：审核复合视图
# （``GET /documents/{id}/review`` 的 ``QuestionReviewOut.regions``）与 ``PUT
# /questions/{id}/regions`` 的回执必须是**同一个 schema**——"形状一致"正是"前端拿到写回执
# 就能直接替换本地状态"的前提。两个各自定义的同名模型会被 FastAPI 在 OpenAPI 里一起改写
# 成长名（``jianti_api__routers__…``），把既有的 ``QuestionRegionOut`` 契约一并改掉。
# ``documents.py`` 本来就 import 本文件的模型（``BBox``/``QuestionOption``/``QuestionOut``/…），
# 依赖方向不变、没有新增循环。
class QuestionRegionOut(CamelModel):
    """跨页题目的一个分段框选（``question_regions`` 行）。"""

    id: UUID
    page_id: UUID | None
    page_number: int
    bbox: BBox
    position: int
    #: 10d（决策 29）：``auto_text``/``auto_vision`` 由识题管道生成，``manual`` 由教师画或拖过。
    source: RegionSource
    #: 10e（决策 35）：题面框（``question``）还是答案区（``answer``）。审核组合的 ``regions`` 只有题面框。
    part: RegionPart


class TagOut(CamelModel):
    """题目标签的最小投影。``tag_catalog`` 是另一件事（按学科/学段的候选目录），

    与这里的 ``tags`` 不是同一张表——本文件只读 ``tags``/``question_tags``，从不写
    ``tag_catalog``。
    """

    id: UUID
    name: str
    #: 10d §四：``ai`` = 识题后的标签分类直接挂上的，``manual`` = 教师挂的（含采纳的「AI 建议」）。
    #: 词表读取（``GET /tags``）没有"谁挂的"这回事，恒为 ``manual``。
    source: TagSource = TagSource.MANUAL


class QuestionSourceOut(CamelModel):
    """10f §4.5（决策 43）：一道题的来源——哪份文档、哪一节、第几题、什么时候上传的。

    副本可能同名，只有上传时间分得开，所以 ``uploadedAt`` 始终给出（显示规则见 ``@jianti/domain``
    的 ``formatQuestionSource``）。
    """

    question_id: UUID
    document_id: UUID
    document_name: str
    section_label: str
    number: str
    uploaded_at: datetime
    #: 原卷 PDF 已被「只移除原卷」删掉（题目还在）。
    source_removed: bool
    has_answer: bool


class QuestionMergeOut(CamelModel):
    """10f §4.5（决策 42）：这道题所在的合并组（同一道题的几份）。

    不在组里时 ``QuestionOut.merge`` 为 ``null``。
    """

    group_id: UUID
    main_question_id: UUID
    is_main: bool
    #: 教师点过「设为主版本」——之后新来的一份即使有答案也不自动换。
    pinned: bool
    #: 组内有答案的几份，答案不全相同——卡片上标「各来源答案不一致」。
    answers_disagree: bool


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
    #: null = 还没有整体范围。识题管道按 08 的约定不输出题目整体范围（入库存 ``{}``），
    #: 由教师在审核台框选；审核复合视图里真正的框选在 ``regions``。
    bbox: BBox | None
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
    #: 10f §4.5：不在组里只有自己；在组里是全组，主版本在前。由 ``_question_out()`` 显式补上。
    sources: list[QuestionSourceOut] = Field(default_factory=list)
    merge: QuestionMergeOut | None = None
    #: 教师点过「不是同一道题 / 拆开」：以后不再自动合并。
    merge_opt_out: bool = False

    @field_validator("bbox", mode="before")
    @classmethod
    def _empty_bbox_is_unknown(cls, value: object) -> object:
        return None if value == {} else value


async def load_question_tags(
    session: AsyncSession, question_ids: Sequence[UUID], *, tenant_id: UUID
) -> dict[UUID, list[TagOut]]:
    """一次查询取回一批题目的标签，按 ``question_id`` 分组。

    公开名（不带下划线）：``GET /documents/{id}/review`` 要按题取标签复用到同一份查询
    ——T3 给 ``QuestionOut`` 补了 ``tags`` 字段并说明「读取路径由这里显式补上」，审核
    复合视图里的每道题也带 ``tags``，第二处读路径不该另写一条 join。

    **显式 join 而不是 ``selectinload``**：``Question`` 上没有 ``tags`` relationship
    （加它要改 ``jianti_adapters`` 的模型，不在本任务范围内），``selectinload`` 无从下手。
    这里用一条 ``question_tags ⋈ tags`` 的 join 把整页题目的标签一次拉回、在 Python 里
    按题目分组——``GET /questions`` 因此是 2 条 SQL（题目页 + 这一条），不是 N+1。
    ``GET /questions/{id}`` 传单元素列表，同样是 1 条额外查询。

    ``tenant_id`` 谓词是**深度防御**：``question_ids`` 的调用方都已经按租户取过题目，
    这条查询严格来说是多余的。但这条查询的根表是 ``question_tags``（它自己就带
    ``tenant_id``），一个未来的调用方若把未过滤的 id 列表传进来，没有这个谓词就会把
    别的租户的标签名读出来——让查询**在它自己的条件上**就是租户作用域的，不依赖调用方
    记得先过滤。
    """
    if not question_ids:
        return {}
    stmt = (
        select(QuestionTag.question_id, Tag.id, Tag.name, QuestionTag.source)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(
            QuestionTag.tenant_id == tenant_id,
            QuestionTag.question_id.in_(list(question_ids)),
        )
        .order_by(Tag.name, Tag.id)
    )
    grouped: dict[UUID, list[TagOut]] = {}
    for question_id, tag_id, name, source in (await session.execute(stmt)).all():
        grouped.setdefault(question_id, []).append(TagOut(id=tag_id, name=name, source=source))
    return grouped


def source_out(row: SourceRow) -> QuestionSourceOut:
    return QuestionSourceOut(
        question_id=row.question_id,
        document_id=row.document_id,
        document_name=row.document_name,
        section_label=row.section_label,
        number=row.number,
        uploaded_at=row.uploaded_at,
        source_removed=row.source_removed,
        has_answer=row.has_answer,
    )


def provenance_update(question: Question, provenance: Provenance | None) -> dict[str, Any]:
    """``QuestionOut`` 的 ``sources``/``merge`` 两项（``model_copy(update=...)`` 用），审核视图也复用。"""
    if provenance is None:
        return {"sources": [], "merge": None}
    merge = (
        QuestionMergeOut(
            group_id=provenance.group_id,
            main_question_id=provenance.main_question_id,
            is_main=provenance.main_question_id == question.id,
            pinned=provenance.pinned,
            answers_disagree=provenance.answers_disagree,
        )
        if provenance.group_id is not None and provenance.main_question_id is not None
        else None
    )
    return {"sources": [source_out(row) for row in provenance.sources], "merge": merge}


def _question_out(question: Question, tags: list[TagOut], provenance: Provenance | None) -> QuestionOut:
    """``QuestionOut.model_validate`` + 注入标签与来源——``model_copy(update=...)`` 不重跑校验，

    传进去的已经是 ``TagOut`` / ``QuestionSourceOut`` 实例，与字段的声明类型一致。
    """
    return QuestionOut.model_validate(question).model_copy(
        update={"tags": tags, **provenance_update(question, provenance)}
    )


async def build_question_out(session: AsyncSession, ctx: TenantContext, question: Question) -> QuestionOut:
    """单题的完整 ``QuestionOut``（标签 + 来源）——详情、编辑回执、手动补题、合并操作的回执共用。"""
    tags = (await load_question_tags(session, [question.id], tenant_id=ctx.tenant_id)).get(question.id, [])
    provenance = await load_provenance(session, tenant_id=ctx.tenant_id, questions=[question])
    return _question_out(question, tags, provenance.get(question.id))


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
    #: 10f §4.5：按来源文档筛——题目自己属于这份文档，或它所在的合并组里有这份文档的题。
    document_id: UUID | None = None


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

    filters = [
        Question.tenant_id == ctx.tenant_id,
        # 10f §4.5：只返回卡片——不在合并组里的题 + 各组的主版本（同一道题在题库里只出现一次）。
        or_(
            Question.merge_group_id.is_(None),
            exists(
                select(QuestionMergeGroup.id).where(
                    QuestionMergeGroup.id == Question.merge_group_id,
                    QuestionMergeGroup.main_question_id == Question.id,
                )
            ),
        ),
    ]
    if params.status is not None:
        filters.append(Question.status == params.status)
    if params.document_id is not None:
        member = aliased(Question)
        filters.append(
            or_(
                Question.document_id == params.document_id,
                and_(
                    Question.merge_group_id.is_not(None),
                    exists(
                        select(member.id).where(
                            member.merge_group_id == Question.merge_group_id,
                            member.document_id == params.document_id,
                        )
                    ),
                ),
            )
        )

    count_stmt = select(func.count()).select_from(Question).where(*filters)
    total = (await session.execute(count_stmt)).scalar_one()

    stmt = select(Question).where(*filters)
    for key in sort_keys:
        column = _SORT_COLUMNS[key.field]
        stmt = stmt.order_by(column.desc() if key.descending else column.asc())
    stmt = stmt.offset((params.page - 1) * params.page_size).limit(params.page_size)
    rows = (await session.execute(stmt)).scalars().all()

    tags_by_question = await load_question_tags(
        session, [row.id for row in rows], tenant_id=ctx.tenant_id
    )
    provenance = await load_provenance(session, tenant_id=ctx.tenant_id, questions=rows)
    return Page[QuestionOut](
        items=[
            _question_out(row, tags_by_question.get(row.id, []), provenance.get(row.id)) for row in rows
        ],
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


# ── 批量移动 / 批量删除（docs/rebuild/11 Task 8，R19：卡片＝主版本，操作按整组展开）─────
#
# 两条字面量路径都必须声明在 ``/{question_id}`` 之前——本文件模块 docstring 那条规则原话。


class MoveQuestionsRequest(CamelModel):
    """``POST /questions/batch-move`` 的请求体。``folderId`` 刻意**必填**（没有默认值）：

    旧系统把"没传 folderId"悄悄当成"不动"，这是一个 bug——这里改成显式必填，缺这个键就是
    422，``null`` 才是「移到未分类」。``ids`` 去重后按 R19 展开成整组，上限与
    ``BatchDeleteQuestionsRequest`` 同一条旧系统依据（``lib/question-bulk-actions.ts``
    一次最多操作 500 道）。
    """

    model_config = ConfigDict(extra="forbid")
    ids: list[UUID] = Field(min_length=1, max_length=500)
    folder_id: UUID | None


class MoveQuestionsResult(CamelModel):
    #: 展开成整组之后实际改动的题数（R19）——移动一张合并卡片时不是请求里 ``ids`` 的个数。
    moved: int
    folder_id: UUID | None


@router.post(
    "/batch-move",
    response_model=MoveQuestionsResult,
    operation_id="moveQuestionsToFolder",
    summary="批量移动题目到文件夹（folderId=null 为未分类；按合并组整组展开，R19）",
)
async def move_questions_to_folder(
    payload: MoveQuestionsRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> MoveQuestionsResult:
    """题库里挪一张合并卡片的文件夹，动的是它背后的全部来源题（R19）——不是只挪主版本那一行

    （换过主版本的卡片仍然待在原文件夹，这条端点是唯一会改它的入口）。

    顺序：``folderId`` 非空先校验它是本租户的文件夹（否则 404「目标文件夹不存在」）→
    ``ids`` 去重后必须全部存在且属于本租户（否则 404「部分题目不存在或不属于当前教师」，
    与 ``batch_delete_questions`` 同一措辞）→ 按 R19 展开成整组 → 一条 ``UPDATE`` 落库。
    ``moved`` 是展开后的题数，不是请求里 ``ids`` 的个数。
    """
    if payload.folder_id is not None:
        folder = await FolderRepository(session, ctx.tenant_id).get(payload.folder_id)
        if folder is None:
            raise NotFoundError("目标文件夹不存在")

    unique_ids = list(dict.fromkeys(payload.ids))
    found_ids = set(
        (
            await session.execute(
                select(Question.id).where(
                    Question.tenant_id == ctx.tenant_id, Question.id.in_(unique_ids)
                )
            )
        ).scalars()
    )
    if len(found_ids) != len(unique_ids):
        raise NotFoundError("部分题目不存在或不属于当前教师")

    expanded = await expand_to_groups(session, tenant_id=ctx.tenant_id, ids=unique_ids)

    await session.execute(
        update(Question)
        .where(Question.tenant_id == ctx.tenant_id, Question.id.in_(expanded.question_ids))
        .values(folder_id=payload.folder_id, updated_at=now())
    )
    await session.flush()

    return MoveQuestionsResult(moved=len(expanded.question_ids), folder_id=payload.folder_id)


class BatchDeleteQuestionsRequest(CamelModel):
    #: 旧系统 lib/question-bulk-actions.ts 的上限：一次最多删除 500 道题。
    ids: list[UUID] = Field(min_length=1, max_length=500)


class BatchDeleteResult(CamelModel):
    deleted: int
    file_cleanup_failures: int


#: 批量删除要显式清干净的、以 ``questions.id`` 为外键且 ``ondelete=CASCADE`` 的子表——**不含**
#: ``paper_items``/``assignment_items``/``submission_scores``/``mistake_book`` 那四张
#: RESTRICT 表，那几张正是要保留下来、用来拦住这次删除的。内存 SQLite 不开外键（``tests/api/
#: conftest.py`` 模块 docstring），真实 CASCADE 只在 PostgreSQL 生效——这里显式删一遍，两个
#: 引擎上行为一致；孤儿标签清理（下面）也依赖 ``question_tags`` 已经先被删干净。
async def _delete_cascaded_children(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> None:
    for child_model in (
        QuestionTag,
        QuestionAsset,
        QuestionRegion,
        QuestionExtractionVariant,
        QuestionTagSuggestion,
    ):
        await session.execute(
            delete(child_model).where(
                child_model.tenant_id == tenant_id, child_model.question_id.in_(question_ids)
            )
        )


async def _collect_cleanup_object_keys(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> list[str]:
    """本批要删的题各自的题图/变式图 key——只收 ``crop_key``/``source_key`` 里解析为 ``CROP``

    或 ``GENERATED``、且 ``questionId`` 落在本批里的那些（R8：``xobjects/`` 可能被同一份文档
    的其它题共用，不收；原卷 PDF、页面图同理不在这条清理路径里，那是 ``deleteDocument`` 的
    职责）。**必须**在 ``_delete_cascaded_children`` 删掉 ``question_assets`` 行之前调用。
    """
    if not question_ids:
        return []
    id_set = set(question_ids)
    keys: list[str] = []
    rows = (
        await session.execute(
            select(QuestionAsset.question_id, QuestionAsset.crop_key, QuestionAsset.source_key).where(
                QuestionAsset.tenant_id == tenant_id, QuestionAsset.question_id.in_(question_ids)
            )
        )
    ).all()
    for _question_id, crop_key_value, source_key_value in rows:
        for key in (crop_key_value, source_key_value):
            if key is None:
                continue
            try:
                parsed = parse_key(key)
            except InvalidStorageKeyError:
                continue
            if (
                isinstance(parsed, DocumentKey)
                and parsed.purpose in (Purpose.CROP, Purpose.GENERATED)
                and parsed.question_id in id_set
            ):
                keys.append(key)
    return keys


async def _delete_objects_best_effort(store: StoragePort, keys: Sequence[str], *, tenant_id: UUID) -> int:
    """尽力删除对象，返回失败个数——形状与 ``routers/documents.py::_delete_objects_best_effort``

    一致（存储删除是显式非事务性的，见该函数 docstring：正式清理路径是 ``jianti-admin
    gc-objects`` 的 mark-sweep，这里顺手删一次只是让常见情况立刻省下空间，绝不能让存储层的
    故障把一次已经成功的数据库删除变成 500）。不能跨模块 import 复用那一份——``documents.py``
    单向 import 本模块，反向 import 会造出循环，两处各自维护一份形状相同的小函数。
    """
    unique_keys = [key for key in dict.fromkeys(keys) if key]
    if not unique_keys:
        return 0
    bucket = bucket_for(parse_key(unique_keys[0]), tenant_id=tenant_id)
    try:
        failed = await store.delete_many(unique_keys, bucket=bucket)
    except Exception:  # 存储故障绝不能让已完成的数据库删除变成 500，见 docstring
        return len(unique_keys)
    return len(failed)


@router.post(
    "/batch-delete",
    response_model=BatchDeleteResult,
    operation_id="batchDeleteQuestions",
    summary="批量删除题目（按合并组整组展开 R19；被组卷/作业引用则整批 409；删除权限见 R3）",
)
async def batch_delete_questions(
    payload: BatchDeleteQuestionsRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_DELETE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> BatchDeleteResult:
    """取代旧系统 ``DELETE /api/questions`` 携带 JSON body 的那一处（06 硬规则：不用 DELETE

    带 body）。docs/rebuild/11 R3/R8/R19：

    1. ``ids`` 去重后必须全部存在且属于本租户，否则 404（与 ``move_questions_to_folder``
       同一措辞）。
    2. 按 R19 展开成整组——每个 id 换成它所在合并组的全部成员（不在组里就是它自己）。
    3. 展开后每一道都要过 ``jianti_domains.bank.access.can_delete_question``（教师只能删
       自己创建的题、学校管理员只能删校本题库的题），否则整批 404——不静默摘掉几道就当成功。
    4. 收集只属于这些题的对象 key（题图/变式图，在动数据库之前）；落库顺序：先删这些组的
       ``question_merge_groups`` 行（``main_question_id`` 对 ``questions`` 是 RESTRICT，
       必须先删组才轮到删题；**不调用** ``leave_group``——整组都删，没有谁需要继承内容，
       R19）→ 显式清掉 CASCADE 子表 → 删 ``questions`` 本身。撞上 ``paper_items``/
       ``assignment_items``/``submission_scores``/``mistake_book`` 的 RESTRICT 外键，
       ``IntegrityError`` 翻译成 ``QuestionReferencedError``（409），回滚这个 SAVEPOINT，
       不静默把题从试卷/作业里删掉（R8，旧系统 ``lib/question-bulk-actions.ts`` 的行为是
       明确要消灭的技术债）。
    5. 提交之后清理本租户不再被任何题引用的孤儿 ``tags`` 行。
    6. 对象删除是尽力而为的（同 ``deleteDocument``）：失败个数计入 ``fileCleanupFailures``，
       从不让这次已经成功的数据库删除变成 500。
    """
    unique_ids = list(dict.fromkeys(payload.ids))
    found_ids = set(
        (
            await session.execute(
                select(Question.id).where(
                    Question.tenant_id == ctx.tenant_id, Question.id.in_(unique_ids)
                )
            )
        ).scalars()
    )
    if len(found_ids) != len(unique_ids):
        raise NotFoundError("部分题目不存在或不属于当前教师")

    expanded = await expand_to_groups(session, tenant_id=ctx.tenant_id, ids=unique_ids)

    questions = list(
        (
            await session.execute(
                select(Question).where(
                    Question.tenant_id == ctx.tenant_id, Question.id.in_(expanded.question_ids)
                )
            )
        )
        .scalars()
        .all()
    )
    for question in questions:
        if not can_delete_question(ctx, created_by=question.created_by, visibility=question.visibility):
            raise NotFoundError("部分题目不存在或不属于当前教师")

    question_ids = [question.id for question in questions]
    cleanup_keys = await _collect_cleanup_object_keys(
        session, tenant_id=ctx.tenant_id, question_ids=question_ids
    )

    nested = await session.begin_nested()
    try:
        if expanded.group_ids:
            await session.execute(
                delete(QuestionMergeGroup).where(
                    QuestionMergeGroup.tenant_id == ctx.tenant_id,
                    QuestionMergeGroup.id.in_(expanded.group_ids),
                )
            )
        await _delete_cascaded_children(session, tenant_id=ctx.tenant_id, question_ids=question_ids)
        await session.execute(
            delete(Question).where(Question.tenant_id == ctx.tenant_id, Question.id.in_(question_ids))
        )
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        raise QuestionReferencedError() from None
    await nested.commit()

    # 清理本租户不再被任何题引用的孤儿标签行——上面这批 question_tags 已经删干净，这条
    # NOT EXISTS 只会命中真正的孤儿，不会误删还被别的题用着的标签。
    await session.execute(
        delete(Tag).where(
            Tag.tenant_id == ctx.tenant_id,
            ~exists(select(QuestionTag.tag_id).where(QuestionTag.tag_id == Tag.id)),
        )
    )
    await session.flush()

    failures = await _delete_objects_best_effort(store, cleanup_keys, tenant_id=ctx.tenant_id)
    return BatchDeleteResult(deleted=len(question_ids), file_cleanup_failures=failures)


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
    return await build_question_out(session, ctx, question)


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
    tenant_id: UUID,
    document_id: UUID,
    section_id: UUID,
    number: str,
    exclude_id: UUID | None = None,
) -> bool:
    """``(document_id, section_id, number)`` 上是否已有另一道题——``LIMIT 1`` 存在性查询。

    ``tenant_id`` 谓词是**深度防御**：调用方（``patch_question``、
    ``create_document_question``）都已经先按租户取过文档或题目，``document_id`` 事实上
    已经隐含了租户。加这个谓词的理由与 ``load_question_tags`` 同——让这条查询在
    自己的条件上就是租户作用域的，不依赖调用方先做过归属校验。真实索引
    ``uq_questions_document_id_section_id_number`` 不含 ``tenant_id``（``questions`` 的
    ``tenant_id`` 由上层归属保证），所以这里的谓词只是收窄结果集，不改变命中行为。
    """
    stmt = select(Question.id).where(
        Question.tenant_id == tenant_id,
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


async def _apply_question_update(
    session: AsyncSession,
    ctx: TenantContext,
    question: Question,
    payload: QuestionPatchRequest,
) -> None:
    """把一条局部更新落在**一道已按租户取到的题**上——``PATCH /questions/{id}`` 与

    ``POST /questions/batch-update`` 共用这一份实现。批量端点不得把它抄一遍：冻结契约
    要求两条路径"逐字段一致"，而"一致"这件事只有一处实现能长期保证，两份拷贝迟早漂移。

    四条要点：

    1. **真正局部**：只写 ``model_dump(exclude_unset=True)`` 里出现的字段，省略的一律不动。
    2. **``status=approved`` 清标记**：领域不变量（docs/rebuild/04）是二者互斥，所以显式置
       ``approved`` 时把 ``needs_human_review`` 置假；其余状态不动它（可能是 pending 的
       一道本来就没标记的题）。
    3. **``answer`` 变更重算 ``answer_status``**（R18）：规则与
       ``review.decide_review()`` 逐字一致，理由见下方写入循环里的注释。
    4. **题号/分节变更重校验唯一性**：先做一次"先查后改"的预检给出干净的 409，再用
       SAVEPOINT 包住 flush、捕获 ``IntegrityError`` 后回查一次——两个并发请求都读了
       "不存在"、又都写进去的窗口由数据库唯一约束兜住，抢输的那个同样翻译成
       ``duplicate_question_number``，不会冒成 500（与 ``create_document`` 的
       INSERT-then-catch 同一形状）。

    ``tagIds`` 是**整集替换**：请求里给的每个 id 都必须是本租户的标签，否则 404（不静默
    丢弃无效 id——那会让客户端以为标签保存成功了）。空列表 = 清空标签。

    **调用方责任**：题目必须已经按租户取好再传进来（本函数不重复做归属校验，那是"取题"
    这一步的职责）；批量调用方还要把本函数夹在**自己那一层** SAVEPOINT 里——本函数内部的
    SAVEPOINT 只保证"这一条自己写干净"，前一条成功、后一条失败时把前一条撤掉是批量端点
    的事（见 ``batch_update_questions``）。
    """
    updates = payload.model_dump(exclude_unset=True)

    # 先把下面还要用到的 `question` 列值取成局部变量：``nested.rollback()`` 会把该对象
    # 所有已加载属性 expire 掉，之后在 except 分支里再读 `question.document_id` 会触发一次
    # **隐式刷新**——目标是同一张表的 SELECT，但发生在 async session 的同步属性访问里，
    # 结果是 ``MissingGreenlet``（一个 500），而不是我们想抛的 409。实测踩到过。
    question_id_value = question.id
    document_id = question.document_id
    status_before = question.status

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
            tenant_id=ctx.tenant_id,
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

        # R18：只要 ``answer`` 出现在请求体里，就按**落库后的最终文本**重算
        # ``answer_status``（空/纯空白 → missing，否则 present）。判定规则与
        # ``jianti_domains.ingestion.review.decide_review()`` 和
        # ``create_document_question`` 逐字一致。不做这一步，教师在审核页把答案删空之后
        # 题目会永远停在 present——而 ``questions_only`` 文档"答案尚未补录"这个状态
        # （决策 21）正是靠这一位表达的，它不该只在手动补题那一条路径上被维护。
        # 从 ``question.answer``（刚刚被上面循环写过的最终值）读，而不是从 ``updates``
        # 里取，避免两条取值路径分叉。
        if "answer" in updates:
            question.answer_status = (
                AnswerStatus.MISSING if not question.answer.strip() else AnswerStatus.PRESENT
            )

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
            tenant_id=ctx.tenant_id,
            document_id=document_id,
            section_id=new_section_id,
            number=new_number,
            exclude_id=question_id_value,
        ):
            raise DuplicateQuestionNumberError() from None
        raise
    await nested.commit()

    # 10f §4.3：状态改成 ``approved`` 的题若所属文档已入库，就在这一刻进入题库（能合并就合并）；
    # 从 ``approved`` 改走的题离开它的合并组。放在 SAVEPOINT 之后：题号冲突的 409 不该留下半截合并。
    if question.status is not status_before:
        if question.status is QuestionStatus.APPROVED:
            await enter_bank_for_question(session, tenant_id=ctx.tenant_id, question=question)
        elif status_before is QuestionStatus.APPROVED:
            await leave_group(
                session, tenant_id=ctx.tenant_id, question=question, reason=LeaveReason.UNAPPROVED
            )


@router.post(
    "/{question_id}/merge/opt-out",
    response_model=QuestionOut,
    operation_id="optOutQuestionMerge",
    summary="不是同一道题 / 拆开：以后不再自动合并，在合并组里就离组（幂等）",
)
async def opt_out_question_merge(
    question_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionOut:
    """10f §4.5：审核台的「不是同一道题」与题库的「拆开」共用。

    拆开的是主版本时，剩下的几份按规则选出新主版本。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    await opt_out(session, tenant_id=ctx.tenant_id, question=question)
    return await build_question_out(session, ctx, question)


@router.post(
    "/{question_id}/merge/main",
    response_model=QuestionOut,
    operation_id="setQuestionMergeMain",
    summary="设为主版本（之后新来的一份不再自动换）；不在合并组里 409",
)
async def set_question_merge_main(
    question_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionOut:
    """10f §4.4：题库卡片、组卷、变式都改用这一份；原主版本的文件夹与教师标签转过来。"""
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    await set_main(session, tenant_id=ctx.tenant_id, question=question)
    return await build_question_out(session, ctx, question)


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

    真正干活的逻辑在 ``_apply_question_update()``（批量端点共用同一份，见该函数 docstring）：
    本端点只做三件事——按租户把题取出来（取不到 404）、交给共享函数、再用一次标签查询拼出
    响应。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()

    await _apply_question_update(session, ctx, question, payload)
    return await build_question_out(session, ctx, question)


class BatchQuestionUpdateItem(QuestionPatchRequest):
    """批量请求里的一条：``questionId`` + 与 ``PATCH /questions/{id}`` **完全相同**的可更新字段。

    **继承 ``QuestionPatchRequest`` 而不是把字段抄一遍**——"语义与单题逐字段一致"这条冻结
    契约因此由类型系统兜住：单题请求体将来加/删字段，批量自动跟上，不会出现"批量能改的
    字段集合偷偷比单题少一个"这种漂移。继承来的 ``extra="forbid"`` 与
    ``_reject_explicit_nulls``（显式 ``null`` 写 NOT NULL 列 → 422）也照常生效。

    ``questionId`` 是唯一新增字段，因此不会和 ``QuestionPatchRequest`` 里任何字段撞名
    （Pydantic 会直接把重复字段声明报成 ``NameError``）。
    """

    question_id: UUID


class BatchUpdateQuestionsRequest(CamelModel):
    """``POST /questions/batch-update`` 的请求体。

    上限 500 与 ``BatchDeleteQuestionsRequest.ids`` 同一条旧系统依据（``lib/question-bulk-actions.ts``
    一次最多动 500 道题）。**超限是 422、不是截断**——"采纳全部"只应用一半会让审核状态自相
    矛盾，宁可让教师看到一次明确的失败（与 ``listQuestions`` 对越界 ``pageSize`` 的处理同一取舍）。
    """

    model_config = ConfigDict(extra="forbid")
    updates: list[BatchQuestionUpdateItem] = Field(max_length=500)


class BatchUpdateQuestionsResult(CamelModel):
    """成功回执只有 ``updatedCount``——前端拿到成功后会失效 ``qk.documentReview(id)`` 重取，
    不需要在这里回传整批题目（省一次序列化与一次网络往返）。"""

    updated_count: int


def _duplicate_question_ids(updates: Sequence[BatchQuestionUpdateItem]) -> list[UUID]:
    """按出现顺序列出**重复出现**的 questionId（每个只列一次，保序）。

    "同一条请求里重复出现同一个 questionId"必须 422 而不是静默合并：两条 update 的字段
    可能互相矛盾（先改题干、后改回原值），"合并"得先决定谁覆盖谁，而这个决定在客户端看
    来是隐式的——直接拒绝，让前端把描述"同一道题的多个字段"的那一条 update 拼好再发。
    """
    seen: set[UUID] = set()
    duplicates: list[UUID] = []
    for item in updates:
        if item.question_id in seen and item.question_id not in duplicates:
            duplicates.append(item.question_id)
        seen.add(item.question_id)
    return duplicates


@router.post(
    "/batch-update",
    response_model=BatchUpdateQuestionsResult,
    operation_id="batchUpdateQuestions",
    summary="批量编辑题目（每条各自不同的局部更新；全有或全无）",
)
async def batch_update_questions(
    payload: BatchUpdateQuestionsRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> BatchUpdateQuestionsResult:
    """一次请求对本租户的**多道题**做**各自不同的**局部更新——实施计划 §3.5「采纳全部」。

    "采纳全部文字层/视觉"会把每道题的不同字段设成不同值（题 1 采纳文字层的题干、题 2 采纳
    视觉的答案、……），所以这里是一条 ``updates`` 列表，每条自带 ``questionId``，而**不是**
    "一个 patch 应用到一批 id"。教师点一次按钮因此只发一个请求，而不是几百个串行 PATCH。

    顺序与全有或全无：

    1. **O(1) 形状校验**：``extra="forbid"``、上限 500、NOT NULL 字段的显式 ``null`` 都由
       Pydantic 在反序列化阶段挡掉（422）；重复 ``questionId`` 在这里显式拒绝（也是 422）。
    2. **一次 ``IN (...)`` 加载**所有目标题目（不是 N+1），**再**按本租户过滤——少任何一个
       ``questionId`` 一律 404（不存在与跨租户同响应），整批不落库。
    3. **统一应用**：整批夹在**一个外层 SAVEPOINT** 里，逐条调 ``_apply_question_update()``
       （每条内部还有自己的 SAVEPOINT 用于把唯一约束冲突翻译成 409）。任何一条失败，外层
       SAVEPOINT 回滚掉**整批**写入，再把失败原因原样抛出、附上 ``extra.failedIndex`` /
       ``extra.questionId`` 指出是哪一条。

    为什么不肯"部分成功"：ADOPT_ALL 只应用半批会让审核状态自相矛盾（一半题采纳了文字层、
    一半没有），教师看到的是"点了却只改了一半"，比整批失败更坏。整批失败 + 明确的失败下标，
    教师可以修正那一条再重试。
    """
    updates = payload.updates

    duplicates = _duplicate_question_ids(updates)
    if duplicates:
        raise ValidationError(
            "同一批里同一个 questionId 只能出现一次",
            question_ids=[str(question_id) for question_id in duplicates],
        )
    if not updates:
        return BatchUpdateQuestionsResult(updated_count=0)

    question_ids = [item.question_id for item in updates]
    rows = (
        (
            await session.execute(
                select(Question).where(
                    Question.tenant_id == ctx.tenant_id, Question.id.in_(question_ids)
                )
            )
        )
        .scalars()
        .all()
    )
    by_id = {row.id: row for row in rows}

    # 缺失/跨租户在**任何写入之前**就判掉——这类失败不需要 SAVEPOINT，也不会写脏任何行。
    for position, item in enumerate(updates):
        if item.question_id not in by_id:
            raise NotFoundError(failed_index=position, question_id=item.question_id)

    # 外层 SAVEPOINT 把整批写入圈在一起：某一条失败时回滚它，等于把此前若干条已经 flush
    # 进本事务的写入**全部撤销**。不这么做的话，"全有或全无"就只剩 ``get_session`` 在异常
    # 时回滚整个请求会话这一道保险——那是对的，但它是**请求作用域**的兜底，不该是这条
    # 业务约束的唯一实现：把不变量做在本函数自己的事务边界上，改动这里时（比如将来把
    # 批量端点放进一个更长的事务里）才不会悄悄退化成"点一次改一半"。
    # ``begin_nested()`` 会先 flush 一次当前 pending 状态，所以要开在任何写入之前（同
    # ``_apply_question_update`` 里的说明）。
    nested = await session.begin_nested()
    # ``position`` 是"已成功应用的条数"，失败时正好是失败那条的 0 基下标。
    position = 0
    try:
        for item in updates:
            await _apply_question_update(session, ctx, by_id[item.question_id], item)
            position += 1
    except JiantiError as exc:
        await nested.rollback()
        # 原样保留失败的异常类型/错误码/文案，只补上"是哪一条"——409/422 由失败原因决定，
        # 前端据此把二次确认弹窗聚焦到那一行（``extra.failedIndex`` 是列表下标，0 基）。
        raise type(exc)(
            exc.message, failed_index=position, question_id=updates[position].question_id
        ) from None
    except Exception:
        # 非领域异常（理论上是"别的约束撞了"）：同样先撤销整批再原样抛出，不让半批留在
        # 事务里——外层 get_session 的异常回滚是最后一道保险，不该是唯一一道。
        await nested.rollback()
        raise
    await nested.commit()

    return BatchUpdateQuestionsResult(updated_count=len(updates))


# ``batchDeleteQuestions`` 的请求/响应模型与实现见本文件靠前处（``/{question_id}`` 之前——
# 字面量路径必须声明在参数路由之前，见本文件模块 docstring），与 ``moveQuestionsToFolder``
# 挨着放。


# ── 题目图片资产（docs/rebuild/10 §2.4d、实施计划 §1.2「题目图片资产」）─────
#
# `question_assets` 模型（含 role∈{question,option,answer}/option_key/source/
# native_width/native_height，决策 20）在 04 阶段已落地，本阶段不需要迁移，只补 CRUD。


async def cropper() -> ImageCropPort:
    """``ImageCropPort`` 的唯一真实实现是 ``jianti_adapters.ingestion.cropper.PillowCropper``。

    与 ``deps.storage()``/``deps.model()`` 同一个形状：api 层负责把 adapters 的实现插进
    domains 定义的接口，测试用 ``app.dependency_overrides[cropper]`` 换成
    ``StubCropper`` 或一个记录入参的假实现。

    放在本文件而不是 ``deps.py``，是因为这次改动的范围只落在本文件（见交付说明）；
    它与 ``storage()`` 一样无状态（每次构造一个无字段的实例），将来若有第二个 router
    要裁剪，挪进 ``deps.py`` 不改变这里的调用点形状。
    """
    return PillowCropper()


def _default_asset_label(role: AssetRole) -> str:
    """沿用旧系统「题图」/「答案图」两档默认文案——与 ``ingestion/service.py`` 的

    ``_default_asset_label`` 同一条规则。刻意复制这两行三元表达式而不是跨包 import 一个
    下划线私有函数：``jianti_domains.ingestion.service`` 的私有名不是稳定接口，为省两行
    去依赖它反而更脆。
    """
    return "答案图" if role is AssetRole.ANSWER else "题图"


class QuestionAssetOut(CamelModel):
    """一张题目图片资产的投影。字段与 ``QuestionAsset`` 列一一对应，外加 ``imageUrl``。"""

    id: UUID
    page_id: UUID | None
    kind: AssetKind
    role: AssetRole
    option_key: str | None
    label: str
    source: AssetSource | None
    source_key: str | None
    crop_key: str | None
    native_width: int | None
    native_height: int | None
    bbox: BBox
    position: int
    created_at: datetime
    #: 现场签发的下载 URL——``cropKey`` 优先、回退 ``sourceKey``，两者皆空时 ``null``。
    #: **presigned URL 会过期**（``PRESIGN_GET_TTL_SECONDS`` 300 秒），所以每次读都重新
    #: 签一条，不落库、不缓存——存进库里只会得到一个过期就失效的死链。
    #: 有默认值：``model_validate(asset)`` 时 ORM 行上没有这个属性，由 ``_asset_out()``
    #: 在 ``model_copy(update=...)`` 里注入（与 ``QuestionOut.tags`` 同一手法）。
    image_url: str | None = None


async def _sign_assets_image_urls(
    session: AsyncSession,
    ctx: TenantContext,
    store: StoragePort,
    assets: Sequence[QuestionAsset],
) -> list[str | None]:
    """给整批资产生成**新的**预签名下载 URL（两个 key 都空的那几张给 ``None``）。

    ``cropKey`` 优先于 ``sourceKey``：教师看到并编辑的是裁剪出来的题图
    （``source='rendered_crop'``），``sourceKey``（PDF XObject 原件，决策 19）只在没有
    裁剪图时作为回退。

    授权与签名的两段式实现在 ``jianti_api.files_acl.sign_download_urls``——本函数只负责把
    资产的 key 挑出来。T4 起这条逻辑被 ``GET /documents/{id}/review`` 复用（那边一次要签
    页面图 + 资产图两批），提到公共模块是为了不让第三个调用点漏掉"先授权"这一步。
    """
    keys = [asset.crop_key or asset.source_key for asset in assets]
    return await sign_download_urls(session, ctx, store, keys)


def _asset_out(asset: QuestionAsset, image_url: str | None) -> QuestionAssetOut:
    """``model_validate`` + 注入 ``imageUrl``——``model_copy(update=...)`` 不重跑校验。"""
    return QuestionAssetOut.model_validate(asset).model_copy(update={"image_url": image_url})


async def _assets_out(
    session: AsyncSession,
    ctx: TenantContext,
    store: StoragePort,
    assets: Sequence[QuestionAsset],
) -> list[QuestionAssetOut]:
    urls = await _sign_assets_image_urls(session, ctx, store, assets)
    return [_asset_out(asset, url) for asset, url in zip(assets, urls, strict=True)]


async def _load_question_asset(
    session: AsyncSession, ctx: TenantContext, *, question_id: UUID, asset_id: UUID
) -> QuestionAsset:
    """取一张既属于 ``question_id``、又属于当前租户的资产；取不到一律 404。

    ``question_id`` 也进 WHERE，不是多余的：``asset_id`` 由客户端给出，不校验它确实属于
    路径上的这道题，就能用别的题的 id 去改/删别的题的资产（同租户内是越权编辑，跨租户
    由 ``tenant_id`` 谓词挡成同一个 404）。
    """
    asset = (
        await session.execute(
            select(QuestionAsset).where(
                QuestionAsset.id == asset_id,
                QuestionAsset.question_id == question_id,
                QuestionAsset.tenant_id == ctx.tenant_id,
            )
        )
    ).scalar_one_or_none()
    if asset is None:
        raise NotFoundError()
    return asset


async def _option_key_taken(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    question_id: UUID,
    option_key: str,
    exclude_id: UUID | None = None,
) -> bool:
    """同一题内这个 ``option_key`` 是否已被占用（``LIMIT 1`` 存在性查询）。

    条件与部分唯一索引 ``uq_question_assets_question_id_option_key``
    （``postgresql_where=text("option_key IS NOT NULL")``）**逐字对齐**：只看
    ``question_id + option_key``，**不看 role**——索引不区分角色，这里若多一个
    ``role == 'option'`` 的条件，预检就会放行一个数据库仍会拒绝的写入，预检等于白做。
    反过来说，一张"打散"后角色是 ``question`` 但 ``option_key`` 没清空的资产会继续占着
    那个槽位——这是数据库的行为，预检必须如实反映它（见
    ``_require_option_key_for_option_role`` 关于不做反向规则的说明）。
    """
    stmt = select(QuestionAsset.id).where(
        QuestionAsset.tenant_id == tenant_id,
        QuestionAsset.question_id == question_id,
        QuestionAsset.option_key == option_key,
    )
    if exclude_id is not None:
        stmt = stmt.where(QuestionAsset.id != exclude_id)
    return (await session.execute(stmt.limit(1))).first() is not None


def _require_option_key_for_option_role(role: AssetRole, option_key: str | None) -> None:
    """``role == option`` 必须有 ``optionKey``，否则 422。

    **只有这一个方向。** 刻意不设反向规则（``role != option`` 时允许留着 ``option_key``）：
    「打散」在前端是"角色改回 ``question``"与"``optionKey`` 置空"两次修改，若强行要求
    ``role != option ⇒ option_key is null``，那么"先改角色、后清 optionKey"的顺序会在中途
    被 422 拒绝，只剩"两个字段必须在同一次 PATCH 里一起送"这一条路——把一个本来可以分两步
    的编辑变成必须原子。反过来，``role == option`` 却缺 ``optionKey`` 是真正无意义的状态：
    ``docs/rebuild/12`` 的学生卷按 ``optionKey`` 把图排到对应选项位置，缺键的选项图无处可放
    （决策 20 的原始理由见 ``QuestionAsset`` 的模型 docstring），必须挡。
    """
    if role is AssetRole.OPTION and option_key is None:
        raise ValidationError("角色为 option 的资产必须绑定 optionKey")


async def _next_asset_position(
    session: AsyncSession, *, tenant_id: UUID, question_id: UUID
) -> int:
    """追加到末尾：``max(position) + 1``；这道题还没有任何资产时返回 0。

    ``position`` 本身**不唯一**（R3 的稳定序是 ``position, created_at, id`` 三键，
    docs/rebuild/11），所以两个并发请求拿到同一个值也不会撞约束，只是它们的先后由
    ``id`` 兜底决定。空题返回 0 而不是 1，是与 ``QuestionAsset.position`` 的列默认值
    （0）和识题管道 ``enumerate(question.images)`` 的 0 基编号对齐——否则管道建出的
    资产是 0..n-1、教师在末尾补一张就跳到 n+1，中间留一个空洞。
    """
    highest = (
        await session.execute(
            select(func.coalesce(func.max(QuestionAsset.position), -1)).where(
                QuestionAsset.tenant_id == tenant_id,
                QuestionAsset.question_id == question_id,
            )
        )
    ).scalar_one()
    return int(highest) + 1


class QuestionAssetCreateRequest(CamelModel):
    """``POST /questions/{id}/assets`` 的请求体——实施计划 §1.2。

    ``bbox`` 是 0-100 百分比、原点左上（与 ``jianti_domains.ingestion.ports.PercentBox``
    同一坐标系），与页面像素尺寸无关——这样一份资产的几何信息在页面重新渲染后仍然有效。

    ``bbox`` 上**不额外加值域约束**：``BBox`` 是与 ``QuestionOut`` 共用的模型，而 08 的
    识题管道会给某些题目写入 ``bbox={}``，给 ``BBox`` 加约束会让那些行在
    ``QuestionOut.model_validate`` 时直接 500（见 ``BBox`` 的使用点）。退化框
    （宽/高 <= 0）由 ``percent_box_to_pixels`` 钳到至少 1 像素，不会崩，与识题管道裁剪
    题图时的行为一致。

    ``optionKey`` 的 ``min_length=1``：空字符串不是选项字母，却会占掉那个部分唯一索引的
    槽位——挡在模型层比事后清理干净。
    """

    model_config = ConfigDict(extra="forbid")
    page_id: UUID
    bbox: BBox
    role: AssetRole
    option_key: str | None = Field(default=None, min_length=1)
    label: str | None = None
    kind: AssetKind | None = None


#: PATCH 资产里不允许显式传 ``null`` 的字段——它们对应的列都是 NOT NULL（``option_key``
#: 是唯一可空的那一列）。理由同 ``_NON_NULLABLE_PATCH_FIELDS``：缺失 = 不动，显式 ``null``
#: 写 NOT NULL 列会在 flush 时炸成一个 500。
_ASSET_NON_NULLABLE_PATCH_FIELDS: Final = ("role", "label", "bbox", "position", "kind")


class QuestionAssetPatchRequest(CamelModel):
    """``PATCH /questions/{id}/assets/{asset_id}`` 的请求体——局部更新。

    与 ``QuestionPatchRequest`` 同一套语义：``model_fields_set`` 是唯一判定"这个字段到底
    有没有出现在请求体里"的依据（``model_dump(exclude_unset=True)`` 同理）。这里唯一可空的
    可编辑列是 ``option_key``——显式传 ``null`` 即解绑选项；其余列都是 NOT NULL，显式传
    ``null`` 由下面的校验器直接 422 拒绝。
    """

    model_config = ConfigDict(extra="forbid")
    role: AssetRole | None = None
    option_key: str | None = Field(default=None, min_length=1)
    label: str | None = None
    bbox: BBox | None = None
    position: int | None = None
    kind: AssetKind | None = None

    @model_validator(mode="after")
    def _reject_explicit_nulls(self) -> QuestionAssetPatchRequest:
        nulls = sorted(
            name
            for name in _ASSET_NON_NULLABLE_PATCH_FIELDS
            if name in self.model_fields_set and getattr(self, name) is None
        )
        if nulls:
            raise ValueError(f"这些字段不允许为 null：{', '.join(nulls)}")
        return self


async def crop_page_image(
    store: StoragePort,
    crop_tool: ImageCropPort,
    *,
    page: PageRow,
    tenant_id: UUID,
    bbox: BBox,
) -> CropResult:
    """从一页页图上按百分比 ``bbox`` 裁出一张图（**只裁、不落存储**）——``createQuestionAsset`` 与
    10e 的「绑定待绑定图片」（``POST /documents/{id}/loose-images/{id}/bind``）共用这一段。

    裁剪走 ``ImageCropPort``（真实实现 ``PillowCropper``，内部 ``asyncio.to_thread``），不在这里手写
    Pillow 调用。
    """
    page_bucket = bucket_for(parse_key(page.storage_key), tenant_id=tenant_id)
    # ``stat()`` 只看元数据不搬字节：``get_bytes(max_bytes=...)`` 是**截断**不是拒绝
    # （真实 MinIO 实现里 ``effective_length = length if length is not None else max_bytes``），
    # 25MB 的页图传 20MB 上限只会静默拿到前 20MB 字节。所以"对象在不在"必须先问 stat。
    if await store.stat(page.storage_key, bucket=page_bucket) is None:
        raise StorageObjectMissingError(f"第 {page.page_number} 页的存储对象缺失，无法裁剪")
    page_bytes = await store.get_bytes(
        page.storage_key, bucket=page_bucket, max_bytes=LIMITS[Purpose.PAGE].max_bytes
    )
    return await crop_tool.crop(
        page_bytes, PercentBox(x=bbox.x, y=bbox.y, width=bbox.width, height=bbox.height)
    )


async def build_cropped_question_asset(
    session: AsyncSession,
    ctx: TenantContext,
    store: StoragePort,
    crop_tool: ImageCropPort,
    *,
    question_id: UUID,
    document_id: UUID,
    page: PageRow,
    bbox: BBox,
    role: AssetRole,
    option_key: str | None = None,
    label: str | None = None,
    kind: AssetKind | None = None,
) -> QuestionAsset:
    """裁剪 → 落存储 → 构造一行**尚未 add 进 session** 的 ``QuestionAsset``（``position`` 追加在末尾）。

    调用方负责 ``session.add`` + flush（``createQuestionAsset`` 要把它包进 SAVEPOINT 翻译 ``optionKey`` 的
    唯一约束冲突；绑定待绑定图片没有选项键，直接 add）。存储对象先写、数据库行后写——行写失败留下的孤儿
    对象交给 06 §4.6 的 mark-sweep 回收（见 ``create_question_asset`` 的说明）。
    """
    crop_result = await crop_page_image(store, crop_tool, page=page, tenant_id=ctx.tenant_id, bbox=bbox)

    asset_id = uuid4()
    key = crop_key(document_id, question_id, asset_id)
    await store.put_bytes(
        key,
        crop_result.data,
        bucket=bucket_for(parse_key(key), tenant_id=ctx.tenant_id),
        content_type=crop_result.content_type,
    )

    return QuestionAsset(
        id=asset_id,
        tenant_id=ctx.tenant_id,
        question_id=question_id,
        page_id=page.id,
        kind=kind or AssetKind.FIGURE,
        role=role,
        option_key=option_key,
        # ``label`` 列 NOT NULL，但请求里可以省略——沿用"题图"/"答案图"两档默认文案。
        label=label or _default_asset_label(role),
        source_key=None,
        crop_key=key,
        source=AssetSource.RENDERED_CROP,
        native_width=crop_result.width,
        native_height=crop_result.height,
        bbox=bbox.model_dump(by_alias=True),
        position=await _next_asset_position(session, tenant_id=ctx.tenant_id, question_id=question_id),
    )


@router.get(
    "/{question_id}/assets",
    response_model=list[QuestionAssetOut],
    operation_id="listQuestionAssets",
    summary="列出题目的图片资产（每张都带一条现场签发的 imageUrl）",
)
async def list_question_assets(
    question_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> list[QuestionAssetOut]:
    """按 R3 的稳定序 ``ORDER BY position, created_at, id`` 返回。

    ``position`` 本身不唯一，只按它排序时同 position 的资产顺序由数据库决定；加上
    ``created_at``/``id`` 两个键才是确定性的——组卷渲染（``docs/rebuild/12``）与变式内容
    哈希（``docs/rebuild/11``）都依赖这个顺序。这里返回的是**未分页的完整列表**：一道题的
    资产个数是个位数，分页只会让前端多一次拼装。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    assets = list(
        (
            await session.execute(
                select(QuestionAsset)
                .where(
                    QuestionAsset.tenant_id == ctx.tenant_id,
                    QuestionAsset.question_id == question_id,
                )
                .order_by(
                    QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id
                )
            )
        )
        .scalars()
        .all()
    )
    return await _assets_out(session, ctx, store, assets)


@router.post(
    "/{question_id}/assets",
    response_model=QuestionAssetOut,
    status_code=201,
    operation_id="createQuestionAsset",
    summary="从指定页的百分比 bbox 裁剪出一张图片资产",
)
async def create_question_asset(
    question_id: UUID,
    payload: QuestionAssetCreateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
    crop_tool: Annotated[ImageCropPort, Depends(cropper)],
) -> QuestionAssetOut:
    """裁剪走 ``ImageCropPort``（真实实现 ``PillowCropper``，内部 ``asyncio.to_thread``），

    **不在这里手写 Pillow 调用**——同步解一张 20MB 的页图会独占事件循环，把同一个循环上
    的其它请求一起堵住（``ImageCropPort`` 的 Protocol docstring 原话）。

    这就是"打散/重建几何归组"在后端的对应物（实施计划 §1.2）：没有持久化的"分组"实体，
    前端把不认同的资产删掉、再逐个重新创建（§3.7）。

    顺序：题目 404 → 页必须属于本题所在文档（404）→ 参数校验（422）→ ``optionKey`` 占用
    预检（409）→ 读页 → 裁剪 → 落存储 → 插行（SAVEPOINT + ``IntegrityError`` 回查翻 409）。
    预检排在裁剪之前：一个注定 409 的请求不该先花一次解码 + 一次上传。

    存储对象先写、数据库行后写。行写失败（含并发撞唯一索引）留下的孤儿对象**不做同步
    删除**：交给 06 §4.6 的 mark-sweep 回收（``jianti-admin gc-objects``，24 小时宽限期），
    与识题管道裁剪题图时的处置一致——同步删会让一次 HTTP 请求多一次可能失败的存储往返，
    还得先决定"行没写进去、对象删失败了"该怎么办。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    document_id = question.document_id

    # pageId 由客户端给出，必须属于本题所在文档且属于当前租户：否则能把题图挂到别的
    # 文档的页上（即便同租户也没有意义——crop 的几何信息与那份页图对不上）。
    page = (
        await session.execute(
            select(PageRow).where(
                PageRow.id == payload.page_id,
                PageRow.document_id == document_id,
                PageRow.tenant_id == ctx.tenant_id,
            )
        )
    ).scalar_one_or_none()
    if page is None:
        raise NotFoundError()

    _require_option_key_for_option_role(payload.role, payload.option_key)
    if payload.option_key is not None and await _option_key_taken(
        session,
        tenant_id=ctx.tenant_id,
        question_id=question_id,
        option_key=payload.option_key,
    ):
        raise ConflictError(f"选项 {payload.option_key} 已被本题的另一张图片占用")

    asset = await build_cropped_question_asset(
        session,
        ctx,
        store,
        crop_tool,
        question_id=question_id,
        document_id=document_id,
        page=page,
        bbox=payload.bbox,
        role=payload.role,
        option_key=payload.option_key,
        label=payload.label,
        kind=payload.kind,
    )

    # SAVEPOINT 在 add 之前开好：``begin_nested()`` 会先把当前 pending 状态 flush 一次，
    # 若等到 add 之后再开，那次隐式 flush 就落在 try 之外，IntegrityError 会冒成 500
    # （同 patch_question 的说明）。
    nested = await session.begin_nested()
    session.add(asset)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        # 预检说"没人占"、写下去仍撞部分唯一索引（并发窗口）：回查确认撞的确实是
        # option_key 而不是别的约束，翻译成同一个 409；回查为空则原样抛出，不冒认。
        if payload.option_key is not None and await _option_key_taken(
            session,
            tenant_id=ctx.tenant_id,
            question_id=question_id,
            option_key=payload.option_key,
        ):
            raise ConflictError(f"选项 {payload.option_key} 已被本题的另一张图片占用") from None
        raise
    await nested.commit()

    return (await _assets_out(session, ctx, store, [asset]))[0]


@router.patch(
    "/{question_id}/assets/{asset_id}",
    response_model=QuestionAssetOut,
    operation_id="updateQuestionAsset",
    summary="编辑资产的角色/选项绑定/标签/几何/顺序（局部更新）",
)
async def update_question_asset(
    question_id: UUID,
    asset_id: UUID,
    payload: QuestionAssetPatchRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> QuestionAssetOut:
    """局部更新一张资产——docs/rebuild/10 §2.4d + 实施计划 §1.2。

    三条要点：

    1. **真正局部**：只写 ``model_dump(exclude_unset=True)`` 里出现的字段，省略的一律不动。
    2. **``role == option`` 必须有 ``optionKey``**：判定用的是"改完之后"的值（请求没带
       ``role`` 就用库里现有的，没带 ``optionKey`` 同理），所以单独把 ``role`` 改成
       ``option`` 而库里本来就有 ``optionKey`` 是允许的。**只有这一个方向**，反向规则
       故意不做——理由见 ``_require_option_key_for_option_role``。
    3. **``optionKey`` 变更先查后改 + 约束兜底**：预检给出干净的 409；并发窗口由部分唯一
       索引兜住，``IntegrityError`` 回查后翻译成同一个 409（同 ``patch_question``）。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    asset = await _load_question_asset(session, ctx, question_id=question_id, asset_id=asset_id)

    updates = payload.model_dump(exclude_unset=True)

    # 结果值在进入写入之前就先算好成普通局部变量——``nested.rollback()`` 会 expire 掉
    # ``asset`` 的所有已加载属性，之后在 except 分支里再读 ``asset.option_key`` 会触发一次
    # 隐式刷新（async session 里同步属性访问 = MissingGreenlet，一个 500）。
    result_role: AssetRole = updates.get("role", asset.role)
    result_option_key: str | None = updates.get("option_key", asset.option_key)
    _require_option_key_for_option_role(result_role, result_option_key)

    option_key_changed = "option_key" in updates
    if (
        option_key_changed
        and result_option_key is not None
        and await _option_key_taken(
            session,
            tenant_id=ctx.tenant_id,
            question_id=question_id,
            option_key=result_option_key,
            exclude_id=asset_id,
        )
    ):
        raise ConflictError(f"选项 {result_option_key} 已被本题的另一张图片占用")

    nested = await session.begin_nested()
    try:
        # 字段名与列名一一对应（见 QuestionAssetPatchRequest），没有需要特殊处理的成员——
        # 嵌套的 ``bbox`` 已经被 ``model_dump`` 展平成 ``{x,y,width,height}`` 字典，与
        # ORDERED_JSON 的既有存法一致，不需要再 dump 一次。
        for field, value in updates.items():
            setattr(asset, field, value)
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        # 回查为空说明撞的不是 option_key 唯一约束——原样抛出，不冒认。
        if (
            option_key_changed
            and result_option_key is not None
            and await _option_key_taken(
                session,
                tenant_id=ctx.tenant_id,
                question_id=question_id,
                option_key=result_option_key,
                exclude_id=asset_id,
            )
        ):
            raise ConflictError(
                f"选项 {result_option_key} 已被本题的另一张图片占用"
            ) from None
        raise
    await nested.commit()

    return (await _assets_out(session, ctx, store, [asset]))[0]


@router.delete(
    "/{question_id}/assets/{asset_id}",
    status_code=204,
    operation_id="deleteQuestionAsset",
    summary="删除一张图片资产（只删数据库行，存储对象交给 GC）",
)
async def delete_question_asset(
    question_id: UUID,
    asset_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """204，**只删 ``question_assets`` 行**——``crop_key``/``source_key`` 指向的存储对象

    故意不在这里同步删除。06 §4.6 的对象回收是 mark-sweep：``question_assets`` 的两列都在
    GC 的引用台账（``admin/gc_objects.py`` 的 ``REFERENCED_KEY_SOURCES``）里，行一删，对象
    就在下一次 ``jianti-admin gc-objects`` 时按 24 小时宽限期被回收。同步删有两条具体的
    坏处：一次 HTTP 请求被追加一次可能超时/失败的存储往返（还要决定"行删了、对象删失败"
    怎么办），以及一旦删错了行，对象已经不可能恢复——而拖延回收只是多占一天存储。
    """
    asset = await _load_question_asset(session, ctx, question_id=question_id, asset_id=asset_id)
    await session.delete(asset)
    # 10e：这张图若是「绑定待绑定图片」建出来的，那张待绑定图片退回 pending——删掉了图，绑定也就不在了，
    # 不留一个 ``bound`` 却指着虚空的状态（与 ``unbindLooseImage`` 的结果一致，只是入口不同）。
    await session.execute(
        update(DocumentImage)
        .where(
            DocumentImage.tenant_id == ctx.tenant_id,
            DocumentImage.bound_question_id == question_id,
            DocumentImage.bound_asset_id == asset_id,
        )
        .values(**UNDECIDED_LOOSE_IMAGE, updated_at=now())
    )


# ── 分段框选的写端点（docs/rebuild/10 §2.4、实施计划 §1.2）─────────────────
#
# 全库此前没有任何写路径能产出真实的 ``questions.bbox``：识题管道写入的每道题都是
# ``bbox={}``（``ingestion/service.py`` 六处字面量），``QuestionPatchRequest`` 没有 bbox
# 字段，也没有 region 的写端点。于是两个缺口同源：(a) 审核工作台里教师拖拽/改数值的框选
# 结果无处保存；(b) T8 的 re-extract 在无 region 行时回退读 ``questions.page_number +
# bbox``，而 ``bbox={}`` 会让回退分支直接 422——每一道管道产出的题都重识别不了。本端点整体
# 替换该题的 region 集合（有序），并把题目的主页面/主框同步成第一个 region，两个缺口一起关。

#: 一次请求最多接受多少个 region——跨页题给足余量；超过是 422、**不截断**（与
#: ``listQuestions`` 对越界 ``pageSize`` 的取舍一致）。
_MAX_QUESTION_REGIONS: Final[int] = 8


class QuestionRegionIn(CamelModel):
    """``PUT /questions/{id}/regions`` 里的一个分段框选。

    ``pageId`` 可选：前端从审核载荷里拿得到页面 id 时就带上（服务端据此额外校验它确实指向
    本题所在文档的那一页），只拿得到页码时省略，服务端按 ``pageNumber`` 解析。``bbox`` 与
    ``QuestionAssetCreateRequest.bbox`` 同一坐标系（0-100 百分比、原点左上）。
    """

    model_config = ConfigDict(extra="forbid")
    page_id: UUID | None = None
    page_number: int
    bbox: BBox


class QuestionRegionsUpdateRequest(CamelModel):
    """整体替换请求：数组顺序即 ``position``（0 起），允许空数组（清空这个 part 的全部框选）。

    ``part``（10e §三，决策 35）：只整段替换这一个 part——缺省（省略或 ``null``）即 ``question``（题面框，
    10d 之前的请求形状原样有效）；``answer`` 是答案区，空数组即删掉答案区。另一个 part 的行一律不动。
    声明成可空而不是 ``= RegionPart.QUESTION``：生成的 TS 类型里带非空默认值的字段是必填的，那会让
    既有调用方（只传 ``regions``）在类型层面失效。
    """

    model_config = ConfigDict(extra="forbid")
    regions: list[QuestionRegionIn] = Field(max_length=_MAX_QUESTION_REGIONS)
    part: RegionPart | None = None


class QuestionRegionsOut(CamelModel):
    """写回执——回传落库后**这个 part** 的 region 列表（按 ``position`` 排序），前端可直接替换本地状态。"""

    question_id: UUID
    part: RegionPart = RegionPart.QUESTION
    regions: list[QuestionRegionOut] = Field(default_factory=list)


def _duplicate_page_numbers(regions: Sequence[QuestionRegionIn]) -> list[int]:
    """按出现顺序列出重复出现的 ``pageNumber``（每个只列一次）——纯计算，不碰数据库。"""
    seen: set[int] = set()
    duplicates: list[int] = []
    for region in regions:
        if region.page_number in seen and region.page_number not in duplicates:
            duplicates.append(region.page_number)
        seen.add(region.page_number)
    return duplicates


async def _load_document_pages_by_number(
    session: AsyncSession, ctx: TenantContext, *, document_id: UUID, page_numbers: Sequence[int]
) -> dict[int, PageRow]:
    """按 ``(document_id, page_number, tenant_id)`` 一次取回这批页行（不是 N+1）。

    三条件谓词与 T8 ``_crop_region_image`` 的按号取页、T4 资产端点的按 id 取页**同一个
    形状**（少任何一个都能读到别的文档/别的租户的页）——只是这里按页号批量取，因为一次请求
    要校验多个 region。页码不在该文档时对应键缺失，调用方翻成 404。
    """
    if not page_numbers:
        return {}
    rows = (
        (
            await session.execute(
                select(PageRow).where(
                    PageRow.document_id == document_id,
                    PageRow.tenant_id == ctx.tenant_id,
                    PageRow.page_number.in_(list(page_numbers)),
                )
            )
        )
        .scalars()
        .all()
    )
    return {row.page_number: row for row in rows}


@router.put(
    "/{question_id}/regions",
    response_model=QuestionRegionsOut,
    operation_id="updateQuestionRegions",
    summary="整体替换题目的题面框或答案区（part；数组顺序即 position，题面框同步题目主页面与主框）",
)
async def update_question_regions(
    question_id: UUID,
    payload: QuestionRegionsUpdateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> QuestionRegionsOut:
    """整体替换该题的分段框选——docs/rebuild/10 §2.4 的框选调整落库点。

    语义与顺序：

    1. **题目 404**（跨租户同响应）。
    2. **请求内重复页码 422（预检查）**：``question_regions`` 有
       ``UniqueConstraint(question_id, page_number, part)``（10e）。不先在这里给出干净错误，下面的
       delete + insert 会撞约束冒成一个 500；预检查也保证这个 422 之前一行都没动。
    3. **bbox 合法性 422**（纯计算，先于任何 IO）：复用 ``normalize._validated_box``——
       它与识题管道 / 窄范围重识别用的是**同一份**判据（本文件 T8 的 re-extract 已经 import
       了它，这里复用同一个函数、不是新写第二份判断）。**刻意不用**
       ``safe_extraction_box``：后者对缺字段有默认值，会把空框/退化框静默钳成 10%×10% 的
       角落裁剪，正是要避免的那种"错误识别被当成成功"。
    4. **页必须存在且属于本文档 404**：按 ``pageNumber`` 在本题所在文档里解析；给了
       ``pageId`` 时还要求它等于解析出来的那一页（否则客户端把别页/别文档的 id 传了进来）。
    5. **整体替换**：一个 SAVEPOINT 里先删后插，``position`` 按数组下标；随后把
       ``questions.page_number`` / ``questions.bbox`` 同步成第一个 region（规格验收 22
       「题目的主页面为第一个 region」）——这正是让 T8 的 re-extract 重新可用的那一步。
       **空数组时只清 region、绝不动题目的主页面/主框**：清空框选不等于抹掉题目的主框。
       10e：只删、只插请求里 ``part`` 那一种；主页面/主框只跟题面框（``part = question``）同步，
       写答案区从不动它。

    失败全部是既有的类型化错误（404/422），没有新错误码；除成功路径外不写任何行。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    # ``nested.rollback()`` 会 expire 掉 ``question`` 的已加载属性；先把下面还要用的列值取成
    # 局部变量，避免回滚后在 async session 的同步属性访问里触发 MissingGreenlet（同 patch_question）。
    document_id = question.document_id
    question_id_value = question.id

    regions = payload.regions
    part = payload.part or RegionPart.QUESTION

    # 1) 请求内重复页码——预检查，绝不落库。
    duplicates = _duplicate_page_numbers(regions)
    if duplicates:
        raise ValidationError("同一次请求里同一页码只能出现一次", page_numbers=duplicates)

    # 2) bbox 合法性（纯计算，先于任何 IO）。请求模型已经保证四个字段都在，这里再挡退化框
    #    （width/height <= 0、非有限数）——这类框 ``_validated_box`` 会判不合法。
    boxes: list[dict[str, Any]] = []
    for region in regions:
        box = region.bbox.model_dump(by_alias=True)
        if _validated_box(box) is None:
            raise ValidationError(
                f"第 {region.page_number} 页的框选区域不合法（x/y/width/height 必须是有限数字，"
                "且 width/height 大于 0）",
                page_number=region.page_number,
            )
        boxes.append(box)

    # 3) 页必须存在于本文档（pageNumber 解析）；给了 pageId 时必须指向同一页。
    pages_by_number = await _load_document_pages_by_number(
        session, ctx, document_id=document_id, page_numbers=[r.page_number for r in regions]
    )
    resolved: list[tuple[PageRow, dict[str, Any]]] = []
    for region, box in zip(regions, boxes, strict=True):
        page = pages_by_number.get(region.page_number)
        if page is None:
            raise NotFoundError(f"第 {region.page_number} 页不存在")
        if region.page_id is not None and region.page_id != page.id:
            raise NotFoundError(f"第 {region.page_number} 页与给定的 pageId 不匹配")
        resolved.append((page, box))

    # 4) 整体替换。显式核心 ``delete()`` 而不是逐行 ``session.delete()``：ORM 删除要到 flush
    #    才发 DELETE，而 SQLAlchemy 在同一个 flush 里**先发 INSERT 后发 DELETE**，同页号的重建
    #    会自己撞上 ``UniqueConstraint(question_id, page_number)``。这里先执行一条 DELETE 把旧行
    #    清干净，再插新行。``question_regions.page_id`` 是 ``SET NULL``，删除重建不牵累别处。
    nested = await session.begin_nested()
    try:
        await session.execute(
            delete(QuestionRegion).where(
                QuestionRegion.tenant_id == ctx.tenant_id,
                QuestionRegion.question_id == question_id_value,
                QuestionRegion.part == part,
            )
        )
        for position, (page, box) in enumerate(resolved):
            session.add(
                QuestionRegion(
                    tenant_id=ctx.tenant_id,
                    question_id=question_id_value,
                    page_id=page.id,
                    page_number=page.page_number,
                    bbox=box,
                    position=position,
                    # 10d：教师经这个端点写的框一律是人工框，重新识别永不覆盖。
                    source=RegionSource.MANUAL,
                    part=part,
                )
            )
        # 主页面/主框同步成第一个题面 region。**空数组时 resolved 为空**，这一步整块跳过——清空
        # region 不等于抹掉题目的主框，题目仍保留它原本的 page_number/bbox。答案区从不是主框。
        if resolved and part is RegionPart.QUESTION:
            first_page, first_box = resolved[0]
            question.page_number = first_page.page_number
            question.bbox = first_box
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        # 预检查已挡掉请求内的重复；走到这里只可能是并发：另一个请求刚为本插入了同页号的
        # region，而我们的预检查没看见。回查确认撞的确实是它再翻成 422，否则原样抛出、不冒认
        # （同 ``patch_question``/``create_question_asset`` 的写法）。
        existing_numbers = set(
            (
                await session.execute(
                    select(QuestionRegion.page_number).where(
                        QuestionRegion.tenant_id == ctx.tenant_id,
                        QuestionRegion.question_id == question_id_value,
                        QuestionRegion.part == part,
                    )
                )
            ).scalars()
        )
        clashes = sorted(existing_numbers & {region.page_number for region in regions})
        if clashes:
            raise ValidationError("同一题内页码不能重复", page_numbers=clashes) from None
        raise
    await nested.commit()

    rows = (
        (
            await session.execute(
                select(QuestionRegion)
                .where(
                    QuestionRegion.tenant_id == ctx.tenant_id,
                    QuestionRegion.question_id == question_id_value,
                    QuestionRegion.part == part,
                )
                .order_by(QuestionRegion.position, QuestionRegion.page_number, QuestionRegion.id)
            )
        )
        .scalars()
        .all()
    )
    return QuestionRegionsOut(
        question_id=question_id_value,
        part=part,
        regions=[QuestionRegionOut.model_validate(row) for row in rows],
    )


# ── 单题窄范围重识别（docs/rebuild/10 §2.4d、实施计划 §1.2 末条）──────────────
#
# 验收原文：「调整框选后可重新识别该题，结果需教师确认才保存」。所以本端点是"读 + 重跑 +
# 写草稿"三件事，**不写 questions 行**：
#
# 1. 输入是这道题**当前**的框选区域——``question_regions``（跨页分段框选，按 position 排序）；
#    没有 region 行时退回 ``questions.page_number`` + ``questions.bbox``。后者不是异常状态，
#    单块区域是绝大多数题的原貌，管道落库时也只写 questions.bbox，region 行只在教师事后
#    把一道题拆成多块时才存在。
# 2. 识别本身**不是第二套实现**：提示词用的是整卷识题那一份 ``SYSTEM_PROMPT`` /
#    ``build_user_text``（只是喂进去的图少了几张），事件流解的是同一个
#    ``ExtractionStreamParser``，题目归一化走同一个 ``normalize_question``，两路一致性仍是
#    同一个 ``compare_question``。差异只有"喂几张图"与"落哪里"两处——窄范围重识别就是
#    同一次识别作用在更窄的输入上，为它写第二份提示词/解析器正是要避免的那件事。
# 3. 结果写进 ``question_extraction_variants`` 的 ``source=vision`` 行（``payload`` /
#    ``agreement`` / ``field_diff`` / ``answer_source`` 四列一起替换）。审核台读 variant 行
#    是 vision 优先、text 兜底（``documents._load_agreement_facts``），所以替换这一行就足以
#    让教师看到新结论。``source=text`` 那一行**不动**：管道写两条行时两行带的是同一份比较
#    结论，而这里那次比较确实是拿 text 行的 payload 做的、同步更新它那三列也说得通；不更新
#    是因为——它的 payload 这一轮没有重算，把"结论"换成新的、"依据"留在旧的，只会让那一行
#    内部不自洽；而它的比较列只在**没有** vision 行时才会被读到（本端点永远留下 vision 行），
#    留在旧值不会通过任何接口暴露出去。

_REEXTRACT_MAX_OUTPUT_TOKENS: Final[int] = 32_768


class QuestionReExtractOut(CamelModel):
    """``POST /questions/{id}/re-extract`` 的 202 响应——契约只有这两个字段（实施计划 §1.2）。

    完整结果已经落进 variant 行、审核页读得到，没有必要在这里再回一份：那会让这个响应的
    形状跟着 ParsedQuestion 一起漂移，而前端此刻真正需要的只是"这次比对结论是什么"。
    """

    question_id: UUID
    agreement: ExtractionAgreement


async def _load_reextract_regions(
    session: AsyncSession, ctx: TenantContext, question: Question
) -> list[tuple[int, dict[str, Any]]]:
    """这道题当前要重识别的区域，按 ``(page_number, bbox)`` 返回。

    顺序与 ``documents._load_questions_regions`` 一致（``position, page_number, id``）——
    跨页题的"第几块"是教师框选时的顺序，模型收到的图片顺序应当与之一致。只取题面框（10e 起
    ``question_regions`` 里还有答案区）——窄范围重识别识别的是题目本身。
    """
    regions = (
        (
            await session.execute(
                select(QuestionRegion)
                .where(
                    QuestionRegion.tenant_id == ctx.tenant_id,
                    QuestionRegion.question_id == question.id,
                    QuestionRegion.part == RegionPart.QUESTION,
                )
                .order_by(QuestionRegion.position, QuestionRegion.page_number, QuestionRegion.id)
            )
        )
        .scalars()
        .all()
    )
    if regions:
        return [(region.page_number, dict(region.bbox)) for region in regions]
    return [(question.page_number, dict(question.bbox))]


async def _crop_region_image(
    session: AsyncSession,
    store: StoragePort,
    crop_tool: ImageCropPort,
    ctx: TenantContext,
    *,
    document_id: UUID,
    page_number: int,
    bbox: dict[str, Any],
) -> tuple[ModelImage, int, int]:
    """一页一框 → 一张 ``ModelImage``（外加裁剪后的宽高，拼 ``page_sizes`` 用）。

    读页图的顺序与 ``answer_imports._load_page_image`` 逐句一致：``parse_key`` →
    ``isinstance(parsed, DocumentKey)`` → ``bucket_for`` → ``stat``（先探在不在、多大）→
    ``get_bytes``。那条注释里的原因是硬的——``get_bytes(max_bytes=...)`` 是**截断**不是拒绝，
    25MB 的页图传 20MB 上限只会静默拿到前 20MB 字节。

    裁剪**不落存储**：``create_question_asset`` 写 ``crop_key`` 是因为那是一次持久化的资产
    创建，这里的字节只喂给模型，落一个等着被 GC 捡走的对象没有意义。

    ``PillowCropper.crop`` 把 ``PIL.UnidentifiedImageError``（一个 ``OSError``）原样抛出，
    它是 ``ImageUndecodableError`` 的文案所说的"图片无法解码、已损坏"——在这里翻成那个类型化
    异常，页图损坏是 422 而不是 500（``questions`` 的资产端点没做这一步，本端点做，是因为
    它读的页图不经过任何上传校验：框选区域直接决定了裁哪一块，损坏的页图必须先说清楚）。

    ``bbox`` 先过 ``_validated_box`` 再喂给 ``safe_extraction_box``——后者对缺失字段有
    默认值（x/y=0、width/height=10），管道给图像题落库的正是 ``bbox={}``（``service.py``
    的 ``_handle_question``/``_handle_extra`` 都写空对象），直接调用会**静默裁出左上角
    10%×10% 的一小块**、把一次错误的识别当成成功。``normalize.py`` 明文要求调用方先校验，
    这里用同一份校验函数（不是另写一份判据，避免两处判据漂移）；不合法就抛既有的
    ``ValidationError``（422 ``validation_failed``），不新造错误码。
    """
    validated_bbox = _validated_box(bbox)
    if validated_bbox is None:
        raise ValidationError(
            f"第 {page_number} 页的题目框选区域不合法（缺 x/y/width/height），无法裁剪",
            page_number=page_number,
        )

    page = (
        await session.execute(
            select(PageRow).where(
                PageRow.document_id == document_id,
                PageRow.page_number == page_number,
                PageRow.tenant_id == ctx.tenant_id,
            )
        )
    ).scalar_one_or_none()
    if page is None:
        raise NotFoundError(f"第 {page_number} 页不存在")

    parsed = parse_key(page.storage_key)
    if not isinstance(parsed, DocumentKey) or parsed.document_id != document_id:
        raise InvalidStorageKeyError(
            f"第 {page_number} 页的存储 key 与所属文档不匹配", page_number=page_number
        )
    bucket = bucket_for(parsed, tenant_id=ctx.tenant_id)
    stat = await store.stat(page.storage_key, bucket=bucket)
    if stat is None:
        raise StorageObjectMissingError(
            f"第 {page_number} 页图片的存储对象缺失，无法裁剪",
            page_number=page_number,
            storage_key=page.storage_key,
        )
    if stat.size > LIMITS[Purpose.PAGE].max_bytes:
        raise PayloadTooLargeError(
            f"第 {page_number} 页图片超过单页"
            f" {LIMITS[Purpose.PAGE].max_bytes // (1024 * 1024)}MB 上限",
            page_number=page_number,
        )
    page_bytes = await store.get_bytes(
        page.storage_key, bucket=bucket, max_bytes=LIMITS[Purpose.PAGE].max_bytes
    )

    x, y, width, height = safe_extraction_box(validated_bbox)
    try:
        crop_result = await crop_tool.crop(
            page_bytes, PercentBox(x=x, y=y, width=width, height=height)
        )
    except OSError as exc:
        raise ImageUndecodableError(
            f"第 {page_number} 页的页图无法解码，未能裁出这道题的区域", page_number=page_number
        ) from exc

    return (
        ModelImage(
            # 标签沿用协议层唯一的那份文案（``page_label``）。这里的页码是**区域所在的
            # 真实页码**而不是"第几张图"，跨页题的两块因此各自带着自己的页码。
            label=page_label(page_number),
            # 用裁剪结果自己报的 media type，而不是从页图 key 的扩展名反推——字节是
            # cropper 刚编码出来的，它说什么就是什么。
            media_type=crop_result.content_type,
            data_base64=base64.b64encode(crop_result.data).decode("ascii"),
        ),
        crop_result.width,
        crop_result.height,
    )


async def _run_reextraction_stream(
    model_port: ModelPort, request: ModelCallRequest, *, timeout_seconds: float
) -> dict[str, Any] | None:
    """跑完这次窄范围识别的流，返回**第一条** ``question`` 事件的原始 dict（没有则 ``None``）。

    消费方式与 ``ingestion.service.run_extraction_stream`` 完全一致（``parser.push`` 逐帧、
    收尾 ``parser.finish``），区别只是没有 ``_handle_record`` 那一套落库副作用：本端点只问
    "这一道题是什么"，meta/verify/extra/done 四个事件在这里没有接收方（分节、题量对账都是
    整卷识题的概念）。**不提前 break**：`MeteredModel` 靠 ``done`` 那一帧的归一化 usage 写
    用量记录，半路跳出去等于这次调用不计费。

    超过一条 question 事件时取第一条——窄范围输入（一道题的几个裁剪块）正常只会产出一条；
    万一模型把小题 a/b 也拆出来，取第一条是这里唯一说得通的选择，多余的不会静默写坏任何
    已有数据（这一整行 payload 就是本次结果）。

    ## 为什么要一个总超时

    ``ModelPort.stream()`` 的真实网关（``HttpModelGateway``）只有两个上界：**首次发送**用
    ``profile.timeout_seconds``，以及**相邻两帧的空闲间隔**（``STREAM_IDLE_TIMEOUT_SECONDS``
    = 90 秒）。**没有总时长上界**——整卷识题跑在 worker 里、由租约与重试驱动，可以接受这一点；
    本端点是在一个同步 HTTP 请求里驱动流式调用，没有总上界就意味着一个持续吐 token 的请求
    能把一个连接挂到天荒地老。所以这里补一个，用 ``profile.timeout_seconds``（DB 列
    ``timeout_ms``，默认 90000，就是这条 profile 为**一次模型请求**配置的超时），既有机制、
    不新造常量。

    超时落到既有的 ``ModelTimeoutError``（504 ``model_timeout``），**不是**
    ``StreamIdleTimeoutError``——后者的 docstring 明确划定了"空闲"与"总"的分界，借用它会让
    运营把"对端卡死"和"我们主动掐断一个太长的请求"看成同一种故障。没有任何部分写落库：本
    函数的唯一副作用是返回值，写库发生在它返回之后。
    """
    parser = ExtractionStreamParser()
    first: dict[str, Any] | None = None
    try:
        async with asyncio.timeout(timeout_seconds):
            async for delta in model_port.stream(request):
                if not delta.text:
                    continue
                for record in parser.push(delta.text):
                    if first is None and isinstance(record, QuestionRecord):
                        first = record.question
            for record in parser.finish():
                if first is None and isinstance(record, QuestionRecord):
                    first = record.question
    except TimeoutError as exc:
        raise ModelTimeoutError(
            f"窄范围重识别超过 {timeout_seconds:.0f} 秒，已中止"
        ) from exc
    return first


async def _load_variant(
    session: AsyncSession, ctx: TenantContext, *, question_id: UUID, source: ExtractionVariantSource
) -> QuestionExtractionVariant | None:
    return (
        await session.execute(
            select(QuestionExtractionVariant).where(
                QuestionExtractionVariant.tenant_id == ctx.tenant_id,
                QuestionExtractionVariant.question_id == question_id,
                QuestionExtractionVariant.source == source,
            )
        )
    ).scalar_one_or_none()


async def _replace_vision_variant(
    session: AsyncSession,
    ctx: TenantContext,
    *,
    question_id: UUID,
    payload: dict[str, Any],
    agreement: ExtractionAgreement,
    field_diff: list[dict[str, Any]] | None,
    answer_source: AnswerSource | None,
) -> None:
    """把 ``source=vision`` 那一行**替换**成本次重识别的结果。

    **替换不是新增**：``question_extraction_variants`` 有 ``UniqueConstraint(question_id,
    source)``（docs/rebuild/04），一道题一条路只有一行；重识别更新的是"视觉这条路最后看到的
    结论"，语义与整卷识题 ``persist_question`` 里的 ``_upsert_extraction_variant`` 一致。
    那个私有方法不可直接复用（``pg_insert(...).on_conflict_do_update(...)`` 是 Postgres 专属，
    而且仓储的每个方法自开一个 ``session_scope()``、拿的不是本请求的事务），所以这里是同一
    语义的可移植重写：先查后写，并发窗口由 ``UniqueConstraint`` 兜住（``IntegrityError`` 回滚
    SAVEPOINT 后重查、改走更新分支）。

    **``jianti_adapters/ingestion/repository.py::_upsert_extraction_variant`` 是这张表的列集
    的权威出处**：那里 ``values(...)`` / ``on_conflict_do_update(set_=...)`` 列了哪几列，这里
    就必须写哪几列——在仓储新增一列而忘了同步这里，会造成"管道写的行有那一列、本端点写的
    没有"的静默漂移。这处**残余漂移风险是被接受的**（两处 SQL 分属两个包，本任务无法共用同一
    段代码），会提交给最终复核评估。本轮已对齐的点：``updated_at``（见下）。

    **``updated_at`` 显式赋 ``now()``**：仓储的 ``on_conflict_do_update`` 每次都 ``set_`` 它，
    而这里走 ORM 属性赋值——当 payload 与旧行逐字段相同时对象不脏，SQLAlchemy 不会发出任何
    UPDATE，时间戳会停在上一版（同一个动作在两条写路径上留下不同的时间读出）。显式赋值保证
    对象必然变脏、必然发出 UPDATE，与仓储语义对齐。

    **本函数是这次请求里唯一的写**：``questions`` 行的任何一列在任何路径上都没有被赋值过。
    这正是本端点的核心不变量——"结果需教师确认才保存"，题目行只由教师的确认动作改。
    """
    existing = await _load_variant(
        session, ctx, question_id=question_id, source=ExtractionVariantSource.VISION
    )
    # SAVEPOINT 在写之前开好（``begin_nested()`` 自己会先 flush 一次当前 pending 状态，
    # 放在 add 之后开就会让那次隐式 flush 落在 try 之外——同 patch_question 的说明）。
    nested = await session.begin_nested()
    target = existing
    if target is None:
        target = QuestionExtractionVariant(
            tenant_id=ctx.tenant_id,
            question_id=question_id,
            source=ExtractionVariantSource.VISION,
            payload=payload,
            agreement=agreement,
            field_diff=field_diff,
            answer_source=answer_source,
        )
        session.add(target)
    target.payload = payload
    target.agreement = agreement
    target.field_diff = field_diff
    target.answer_source = answer_source
    target.updated_at = now()
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        # ``nested.rollback()`` 已经把这个 SAVEPOINT 关掉——**之后再调用 ``nested.commit()``
        # 会抛 ``ResourceClosedError``（未类型化的 500）**，所以这个分支必须在完成更新后
        # ``return``，让控制流永远走不到函数末尾那行 commit。同 ``documents.py:227-237`` 与
        # ``patch_question``（本文件上方）的写法：两条既有路径都在 except 里 return/raise，
        # 从不"回滚 SAVEPOINT 之后还 commit 它"。
        #
        # 预检说"没有 vision 行"、写下去仍撞唯一约束（并发窗口）：重查确认撞的确实是它，
        # 改走更新；重查为空说明撞的是别的约束，原样抛出，不冒认。回滚后这次 UPDATE 落在
        # 外层事务上（SAVEPOINT 没了），由请求级的 session commit 收尾。
        target = await _load_variant(
            session, ctx, question_id=question_id, source=ExtractionVariantSource.VISION
        )
        if target is None:
            raise
        target.payload = payload
        target.agreement = agreement
        target.field_diff = field_diff
        target.answer_source = answer_source
        target.updated_at = now()
        await session.flush()
        return
    await nested.commit()


@router.post(
    "/{question_id}/re-extract",
    response_model=QuestionReExtractOut,
    status_code=202,
    operation_id="reExtractQuestion",
    summary="按该题当前的框选区域重新识别一次，结果作为草稿写进视觉 variant 行",
)
async def re_extract_question(
    question_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
    crop_tool: Annotated[ImageCropPort, Depends(cropper)],
    model_port: Annotated[ModelPort, Depends(model)],
) -> QuestionReExtractOut:
    """调整框选后重新识别这一道题（docs/rebuild/10 验收项、实施计划 §1.2）。

    ``202`` + ``{questionId, agreement}``。**结果只是草稿**：只替换该题 ``source=vision``
    的 variant 行，``questions`` 行的 stem/options/answer/analysis/status/
    needs_human_review 一个字段都不动，教师通过正常的差异界面确认后再由别的端点落库。

    没有请求体：要识别什么完全由题目当前的位置事实决定（``question_regions``，或题的
    ``page_number``+``bbox``）。让客户端传坐标就多了一条"框选和题目行不一致"的路径，而
    "调整框选后再识别"的前提恰恰是框选**已经**被保存进了这些事实。

    顺序：题目 404 → 文档 404 → 模型配置（409/501 家族，在读任何页图之前——一条"没配模型"
    的请求不该先花掉几次存储读）→ 读区域 → 裁剪 → 调用 → 归一化 → 交叉校验 → 替换 variant 行。
    失败（模型报错、超时、协议违约、页图缺失）全部走既有类型化异常，且没有任何部分写。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    document = (
        await session.execute(
            select(Document).where(
                Document.id == question.document_id, Document.tenant_id == ctx.tenant_id
            )
        )
    ).scalar_one_or_none()
    if document is None:
        raise NotFoundError()

    profile = await resolve_profile(session, tenant_id=ctx.tenant_id, requires_vision=True)

    regions = await _load_reextract_regions(session, ctx, question)
    images: list[ModelImage] = []
    page_sizes: list[tuple[int, int, int]] = []
    for page_number, bbox in regions:
        image, width, height = await _crop_region_image(
            session,
            store,
            crop_tool,
            ctx,
            document_id=question.document_id,
            page_number=page_number,
            bbox=bbox,
        )
        images.append(image)
        page_sizes.append((page_number, width, height))

    request = ModelCallRequest(
        profile=profile,
        system=SYSTEM_PROMPT,
        # ``page_count`` 在这条提示词里说的是"这次一共给了几张图"。窄范围重识别给的是一道题
        # 的几个裁剪块，所以它就是 ``len(images)``；下面 ``normalize_question`` 需要的
        # ``page_count`` 是另一个东西（模型输出里的页码要落在什么范围内），那个必须用文档的
        # 真实页数，不能用图片张数——第 7 页的一道题只送 1 张图，拿 1 当上界会把页码钳到 1。
        text=build_user_text(
            file_name=document.name, page_count=len(images), page_sizes=page_sizes
        ),
        images=tuple(images),
        meter=UsageContext(
            # 用途沿用 PAGE_EXTRACTION：``UsagePurpose`` 没有 re_extract 成员，而它的取值要落进
            # ``usage_records`` 的 CHECK 约束（加一个成员就是一条迁移）。按页计费也说得通——
            # 这次调用花的正是"再识一遍这一页"的钱。
            purpose=UsagePurpose.PAGE_EXTRACTION,
            document_id=document.id,
            page_number=question.page_number,
            page_count=len(images),
        ),
        max_output_tokens=_REEXTRACT_MAX_OUTPUT_TOKENS,
    )

    raw_question = await _run_reextraction_stream(
        model_port, request, timeout_seconds=profile.timeout_seconds
    )
    if raw_question is None:
        raise EmptyModelResponseError("模型没有为这次框选返回任何题目")

    # 模型输出里的页码上界：文档真实页数与本次送达的最大页码取大值。后者只在文档
    # ``page_count`` 落后于实际页行时才有意义（变式题所在的"无原卷文档" page_count=0，
    # 但那种题没有页图、走不到这里）。
    vision_question, _diagnostics = normalize_question(
        raw_question,
        # ``sections`` 就地被 ``normalize_question`` 追加、从不被读回，传空列表与传文档的真实
        # 节列表对返回值**完全等价**（``_resolve_section`` 只 append）——传空是刻意的：本端点
        # 绝不创建 ``document_sections`` 行。
        sections=[],
        page_count=max([document.page_count, *(page_number for page_number, _bbox in regions)]),
        # 标签白名单传空：提示词从来不告诉模型"哪几个标签可用"，管道那份白名单来自
        # ``tag_catalog``（本端点读不到、也不该在主表之外多读一张目录表）。标签不在
        # ``compare_question`` 的比对字段里，教师真正的标签在 ``question_tags`` 上，不受影响。
        allowed_tags=(),
    )

    text_variant = await _load_variant(
        session, ctx, question_id=question_id, source=ExtractionVariantSource.TEXT
    )
    text_question = (
        deserialize_parsed_question(text_variant.payload) if text_variant is not None else None
    )
    # 没有 text variant 行时，用**文档**是否带路径 A 结果区分两个"视觉单侧"取值，而不是
    # 一律 ``vision_single``——两者说的是两件不同的事（``ExtractionAgreement`` 的定义）：
    #   * ``document.text_parse_result`` 非空 = 路径 A 跑过整卷、却（经 ``_handle_extra``
    #     或 ``_handle_question`` 的配对失败）没有捕捉到这道题 → ``VISION_ONLY``；
    #   * 为空 = 这份文档根本没有路径 A（``should_degrade_to_vision_single`` 降级），只有
    #     视觉一条路 → ``VISION_SINGLE``。
    # 图像题（题干/选项全部在图上）正是"路径 A 题数少于视觉题数"时被漏掉的那一类，也就是
    # 教师来重识别的最常见对象，所以这条区分不是纸面精确性。``_handle_extra`` 是这一侧映射的
    # 权威出处（``compare_question(None, vision_question, ...)`` 天然产出 ``VISION_ONLY``）。
    #
    # 这是对管道映射的**近似**、不是逐字一致：``service._handle_question`` 还会对
    # ``text_parse_result`` 做一次服务端降级复核（``should_degrade_to_vision_single`` 按本次
    # 实际拿到的全文重新判定）；本端点手里没有整卷文字层可比对，只能退到"这份文档有没有路径 A
    # 结果"这个文档级事实作判据。
    field_diff: list[dict[str, Any]] | None = None
    if text_question is None:
        agreement = (
            ExtractionAgreement.VISION_ONLY
            if document.text_parse_result is not None
            else ExtractionAgreement.VISION_SINGLE
        )
        answer_source = None
    else:
        comparison = compare_question(
            text_question, vision_question, content_kind=document.content_kind or ContentKind.WITH_ANSWERS
        )
        agreement = comparison.agreement
        answer_source = comparison.answer_source
        field_diff = [
            {
                "field": diff.field,
                "textValue": diff.text_value,
                "visionValue": diff.vision_value,
                "similarity": diff.similarity,
            }
            for diff in comparison.field_diffs
        ] or None

    await _replace_vision_variant(
        session,
        ctx,
        question_id=question_id,
        payload=serialize_parsed_question(vision_question),
        agreement=agreement,
        field_diff=field_diff,
        answer_source=answer_source,
    )
    return QuestionReExtractOut(question_id=question_id, agreement=agreement)
