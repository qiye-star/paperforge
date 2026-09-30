"""``/bank``：题库总览复合端点与教师档案（docs/rebuild/11 Task 7，R2/R4/R5/R18）。

``GET /bank/overview`` 一次性替代旧系统 ``getBankData(ownerId)``（Server Component 直连数据库、5~6 个往返）：
一页卡片 + 分页 + 统计 + 标签 + 来源 + 文件夹 + 分面 + 教师档案。R4：它只接受一组**固定的、类型化的**筛选参数
（``BankOverviewParams``），不是万能查询；检索与聚合的 SQL 在 ``jianti_adapters.bank.search_repository``，
卡片的组装在 ``jianti_api.bank_schemas``。

``PUT /bank/profile`` 写租户级教师档案（R2：``tenant_settings.preferred_*``）。GET 读档案时**不写库**——没有
``tenant_settings`` 行就回缺省档案（照 ``routers/tenant.py`` 的说明），写的时候才 get-or-create。
"""

from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.search_repository import (
    BankFacets,
    BankQuery,
    FacetBucket,
    bank_stats,
    load_teacher_profile,
    scope_facets,
    scope_folders,
    scope_sources,
    scope_tag_names,
    search_cards,
)
from jianti_adapters.db.enums import AnswerStatus, QuestionType
from jianti_adapters.db.models.billing import TenantSettings
from jianti_api.bank_schemas import BankQuestionOut, build_bank_questions
from jianti_api.deps import get_session, require, storage
from jianti_api.pagination import PageParams, Pagination
from jianti_api.schemas import CamelModel
from jianti_core.time import now
from jianti_core.types import TenantContext
from jianti_domains.bank.profile import TeacherProfile, validate_teacher_profile
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort
from jianti_domains.taxonomy import EducationStage

router = APIRouter(prefix="/bank", tags=["bank"])


class BankStatsOut(CamelModel):
    #: 调用方可见的、任何状态的题目行数（含待审题）。
    total: int
    #: 题库卡片数（合并组只算主版本一张）。
    approved: int
    with_assets: int
    papers: int


class FacetCountOut(CamelModel):
    #: ``null`` = 未设置（``NULL`` 与空串合成一个桶，筛选时传 ``__unset__``）。
    value: str | None
    count: int


class BankFacetsOut(CamelModel):
    grades: list[FacetCountOut]
    regions: list[FacetCountOut]
    textbooks: list[FacetCountOut]


class BankProfileOut(CamelModel):
    region: str
    textbook: str
    grades: list[str]


class QuestionFolderOut(CamelModel):
    id: UUID
    parent_id: UUID | None
    name: str
    #: 直属这个文件夹的卡片数（总览里按当前教学范围计）。
    question_count: int


class BankSourceDocumentOut(CamelModel):
    """「来源」筛选的一个选项（一份文档）。

    R24：原名 ``QuestionSourceOut``，与 10f 的题目来源模型撞名（OpenAPI 被改写成两个长名），改名。
    """

    id: UUID
    name: str
    year: int | None
    exam_type: str | None
    region: str | None
    textbook: str | None
    school: str | None


class BankOverviewOut(CamelModel):
    items: list[BankQuestionOut]
    pagination: Pagination
    stats: BankStatsOut
    tags: list[str]
    sources: list[BankSourceDocumentOut]
    folders: list[QuestionFolderOut]
    facets: BankFacetsOut
    profile: BankProfileOut


class BankOverviewParams(CamelModel):
    """``GET /bank/overview`` 的全部 query 参数（必须是端点唯一的 query 模型，见 ``pagination.py``）。

    ``grade``/``region``/``textbook`` 可以取 ``__unset__``（分面的「未设置」桶）；``folderId`` 是文件夹 id 或
    ``unfiled``。空串一律当没传（前端 URL 里 ``?tag=`` 这种残留不该变成「标签名等于空串」的筛选）。
    """

    q: str | None = None
    type: QuestionType | None = None
    tag: str | None = None
    document_id: UUID | None = None
    subject: str | None = None
    stage: EducationStage | None = None
    grade: str | None = None
    region: str | None = None
    textbook: str | None = None
    folder_id: UUID | Literal["unfiled"] | None = None
    answer_status: AnswerStatus | None = None
    #: 来源范围：``mine`` 我的 / ``school`` 本校校本库 / ``public`` 平台公共题库 / ``all`` 全部可见（默认）。
    #: 只收窄列表，统计与聚合不看它。
    scope: Literal["all", "mine", "school", "public"] = "all"
    page: int = Field(1, ge=1)
    page_size: int = Field(30, ge=1, le=100)

    @field_validator(
        "q",
        "type",
        "tag",
        "document_id",
        "subject",
        "stage",
        "grade",
        "region",
        "textbook",
        "folder_id",
        "answer_status",
        mode="before",
    )
    @classmethod
    def _blank_is_absent(cls, value: object) -> object:
        return None if isinstance(value, str) and not value.strip() else value


def _facets_out(facets: BankFacets) -> BankFacetsOut:
    def buckets(items: list[FacetBucket]) -> list[FacetCountOut]:
        return [FacetCountOut(value=item.value, count=item.count) for item in items]

    return BankFacetsOut(
        grades=buckets(facets.grades), regions=buckets(facets.regions), textbooks=buckets(facets.textbooks)
    )


def _profile_out(profile: TeacherProfile) -> BankProfileOut:
    return BankProfileOut(region=profile.region, textbook=profile.textbook, grades=list(profile.grades))


@router.get(
    "/overview",
    response_model=BankOverviewOut,
    operation_id="getBankOverview",
    summary="题库总览：一页卡片 + 统计 + 标签 + 来源 + 文件夹 + 分面 + 教师档案",
)
async def get_bank_overview(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
    params: Annotated[BankOverviewParams, Query()],
) -> BankOverviewOut:
    """列表按全部筛选；``stats`` 不看筛选；标签、来源、文件夹计数、分面只按教学范围（学科 + 学段，R5）。

    一切题目计数与列表都只含调用方可见的题（docs/plan/14 A5：自己创建 ∪ 本校 ``school`` ∪ 平台 ``public``）；
    ``stats.papers`` 仍是全租户（试卷不在 E5 收紧范围内，R12）。

    查询条数固定（每次防抖后的按键都会打一次）：列表 2、卡片组装 5~9、统计 1、标签 1、来源 1、文件夹 1、
    分面 1、档案 1——与这一页有多少张卡片、每张卡片有多少张图无关。
    """
    query = BankQuery(
        q=params.q,
        type=params.type,
        tag=params.tag,
        document_id=params.document_id,
        subject=params.subject,
        stage=params.stage,
        grade=params.grade,
        region=params.region,
        textbook=params.textbook,
        folder_id=params.folder_id,
        answer_status=params.answer_status,
        page=params.page,
        page_size=params.page_size,
        visibility_scope=params.scope,
    )
    rows, total = await search_cards(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, query=query)
    items = await build_bank_questions(
        session, store, tenant_id=ctx.tenant_id, user_id=ctx.user_id, questions=rows
    )
    stats = await bank_stats(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id)
    tags = await scope_tag_names(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, scope=query.scope)
    sources = await scope_sources(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, scope=query.scope)
    folders = await scope_folders(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, scope=query.scope)
    facets = await scope_facets(session, tenant_id=ctx.tenant_id, user_id=ctx.user_id, scope=query.scope)
    profile = await load_teacher_profile(session, tenant_id=ctx.tenant_id)
    return BankOverviewOut(
        items=items,
        pagination=Pagination.build(PageParams(page=params.page, page_size=params.page_size), total=total),
        stats=BankStatsOut(
            total=stats.total, approved=stats.approved, with_assets=stats.with_assets, papers=stats.papers
        ),
        tags=tags,
        sources=[
            BankSourceDocumentOut(
                id=source.id,
                name=source.name,
                year=source.year,
                exam_type=source.exam_type,
                region=source.region,
                textbook=source.textbook,
                school=source.school,
            )
            for source in sources
        ],
        folders=[
            QuestionFolderOut(
                id=folder.id,
                parent_id=folder.parent_id,
                name=folder.name,
                question_count=folder.question_count,
            )
            for folder in folders
        ],
        facets=_facets_out(facets),
        profile=_profile_out(profile),
    )


class BankProfileUpdateRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")
    region: str
    textbook: str
    grades: list[str]


@router.put(
    "/profile",
    response_model=BankProfileOut,
    operation_id="updateTeacherProfile",
    summary="保存教师档案（地区 / 教材版本 / 任教年级，租户级）",
)
async def update_teacher_profile(
    payload: BankProfileUpdateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> BankProfileOut:
    """校验（``validate_teacher_profile``，文案照旧，422 ``validation_failed``）→ get-or-create
    ``tenant_settings``（``routers/models.py::_ensure_tenant_settings`` 的写法）→ 整份覆盖三列。
    """
    profile = validate_teacher_profile(payload.region, payload.textbook, payload.grades)
    row = await session.get(TenantSettings, ctx.tenant_id)
    if row is None:
        row = TenantSettings(tenant_id=ctx.tenant_id)
        session.add(row)
    row.preferred_region = profile.region
    row.preferred_textbook = profile.textbook
    row.preferred_grades = list(profile.grades)
    row.updated_at = now()
    await session.flush()
    return _profile_out(profile)
