"""试卷的入参 / 出参模型与组装函数（docs/plan/12 §4.2，Task 2）。

入参在这里做**字段级**校验（长度、正则、分值 ``0..100`` 且步长 0.5、板块 id / 题型 / 题目不重复、
条目板块存在），给出带字段定位的 422 ``validation_failed``；同样的条目规则在领域层
``jianti_domains.papers.items.check_items`` 再查一次（再加材料连续）——那一层兜住绕过 HTTP
直接调服务函数的路径。

分值出入参都是 JSON number：入参 ``float`` 经 ``Decimal(str(x))`` 入库（``Numeric(6,2)``），
出参 ``float(Decimal)``。Python 的 ``json`` 接受 ``NaN``/``Infinity`` 字面量，``Decimal("NaN")``
进领域层的 ``check_score`` 会抛 ``InvalidOperation``（500）——所以分值字段 ``allow_inf_nan=False``，
在这里就拒成 422。

``build_paper_out`` 用 ``build_bank_questions`` 组题卡，**不走** ``cards_for_ids``：卷里可以有已离开题库的题
（R8：已保存的条目原样保留），也可以有合并组的非主版本（选入之后主版本换了），它们都要原样显示；``inBank``
另用一条查询判定。

``PaperFolderOut`` 只有一份定义（Task 3 的 ``paper_folder_schemas``，这里重导出）：两处各定义一个同名模型，
OpenAPI 会把其中一个改写成前缀长名，生成的前端类型就分裂成两个。

不 import 任何路由模块（同 ``bank_schemas`` 的说明）。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import AfterValidator, ConfigDict, Field, StringConstraints, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.search_repository import cards_for_ids
from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.papers import PaperFolder
from jianti_adapters.papers.print_repository import load_print_rows
from jianti_adapters.papers.repository import (
    LibrarySummary,
    PaperRecord,
    in_bank_question_ids,
    paper_settings,
)
from jianti_adapters.papers.smart_fill_repository import load_fill_candidates
from jianti_api.bank_schemas import BankQuestionOut, build_bank_questions
from jianti_api.files_acl import sign_document_download_urls
from jianti_api.paper_folder_schemas import PaperFolderOut
from jianti_api.schemas import CamelModel
from jianti_domains.enums import AnswerStatus, AssetRole, QuestionType
from jianti_domains.papers.items import MAX_ITEMS, ItemSpec
from jianti_domains.papers.presets import PaperPreset
from jianti_domains.papers.print_view import PrintAsset, PrintVariant, strip_for_variant
from jianti_domains.papers.settings import (
    DEFAULT_PRESET_VERSION,
    PaperSettings,
    SectionSettings,
    resolve_section,
    settings_to_stored,
)
from jianti_domains.papers.smart_fill import FillSection, plan_smart_fill
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import PRINT_PRESIGN_TTL_SECONDS
from jianti_domains.taxonomy import EducationStage


def _half_step(value: float) -> float:
    """``0 ≤ x ≤ 100`` 且 ``x * 2`` 为整数（步长 0.5）。"""
    if not (0 <= value <= 100 and float(value * 2).is_integer()):
        raise ValueError("分值须在 0~100 之间，且为 0.5 的整数倍")
    return value


#: 分值：JSON number，``0..100``、步长 0.5，拒绝 ``NaN``/``±Infinity``。
Score = Annotated[float, Field(ge=0, le=100, allow_inf_nan=False), AfterValidator(_half_step)]
SectionId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,40}$")]
PaperTitle = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
PaperSubtitle = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]


def _to_decimal(value: float) -> Decimal:
    return Decimal(str(value))


# ── 设置 ──────────────────────────────────────────────────────────────────────


class PaperSectionIO(CamelModel):
    """一个板块。``title`` 不含序号（序号由卷面按非空板块的顺序生成，R5）。"""

    model_config = ConfigDict(extra="forbid")

    id: SectionId
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
    accepted_types: list[QuestionType] = Field(min_length=1, max_length=4)
    default_score: Score
    #: 题目进入板块时的初始分序列（R4：``scoreSequence[板块内序号] ?? defaultScore``）。
    score_sequence: list[Score] = Field(default_factory=list, max_length=200)


class PaperSettingsIO(CamelModel):
    """试卷设置 v1（R2，存 ``papers.settings``）。题目顺序、分值、所属板块只在条目里。"""

    model_config = ConfigDict(extra="forbid")

    version: Literal[1]
    preset_key: PaperPreset
    #: 试卷创建时采用的预设版本（阶段 14 D3）。入参可省略：新建 = 该键最大已发布版本，保存 =
    #: 沿用本卷已记录的版本（换了 ``presetKey`` 则取新键的最大已发布版本）；出参恒有值，缺省 1。
    preset_version: Annotated[int, Field(strict=True, ge=1)] | None = None
    subject: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20)]
    stage: EducationStage
    columns: Literal[1, 2]
    show_candidate_info: bool
    notice: Annotated[str, StringConstraints(max_length=1000)]
    sections: list[PaperSectionIO] = Field(min_length=1, max_length=12)

    @model_validator(mode="after")
    def _distinct(self) -> Self:
        ids = [section.id for section in self.sections]
        if len(set(ids)) != len(ids):
            raise ValueError("板块 id 不能重复")
        for section in self.sections:
            if not section.accepted_types or len(set(section.accepted_types)) != len(section.accepted_types):
                raise ValueError("板块接受的题型不能为空、不能重复")
        return self


def settings_from_io(settings: PaperSettingsIO) -> PaperSettings:
    return PaperSettings(
        preset_key=settings.preset_key,
        subject=settings.subject,
        stage=settings.stage,
        columns=settings.columns,
        show_candidate_info=settings.show_candidate_info,
        notice=settings.notice,
        preset_version=settings.preset_version or DEFAULT_PRESET_VERSION,
        sections=tuple(
            SectionSettings(
                id=section.id,
                title=section.title,
                accepted_types=tuple(section.accepted_types),
                default_score=_to_decimal(section.default_score),
                score_sequence=tuple(_to_decimal(score) for score in section.score_sequence),
            )
            for section in settings.sections
        ),
    )


def settings_to_io(settings: PaperSettings) -> PaperSettingsIO:
    return PaperSettingsIO.model_validate(settings_to_stored(settings))


# ── 入参 ──────────────────────────────────────────────────────────────────────


class PaperItemIn(CamelModel):
    model_config = ConfigDict(extra="forbid")

    question_id: UUID
    section_id: SectionId
    score: Score


class PaperWriteIn(CamelModel):
    """保存（``PUT``，整体替换）与新建的共同部分。``items`` 的顺序就是卷面顺序。"""

    model_config = ConfigDict(extra="forbid")

    title: PaperTitle
    subtitle: PaperSubtitle
    settings: PaperSettingsIO
    items: list[PaperItemIn] = Field(min_length=1, max_length=MAX_ITEMS)

    @model_validator(mode="after")
    def _items_match_settings(self) -> Self:
        section_ids = {section.id for section in self.settings.sections}
        seen: set[UUID] = set()
        for item in self.items:
            if item.section_id not in section_ids:
                raise ValueError(f"条目的板块 {item.section_id!r} 不在试卷设置的板块里")
            if item.question_id in seen:
                raise ValueError("同一道题不能在试卷里出现两次")
            seen.add(item.question_id)
        return self

    def item_specs(self) -> list[ItemSpec]:
        return [
            ItemSpec(question_id=item.question_id, section_id=item.section_id, score=_to_decimal(item.score))
            for item in self.items
        ]


class PaperCreateIn(PaperWriteIn):
    #: 放进哪个试卷文件夹；缺省或 ``null`` = 根目录。必须是本租户的文件夹（否则 404）。
    folder_id: UUID | None = None


class PaperMetaIn(CamelModel):
    """改名 / 移动。两项都可选；``folderId`` 显式 ``null`` = 移到根，缺省 = 不动

    （端点读 ``model_fields_set``）。
    """

    model_config = ConfigDict(extra="forbid")

    title: PaperTitle | None = None
    folder_id: UUID | None = None

    @field_validator("title")
    @classmethod
    def _title_not_null(cls, value: str | None) -> str | None:
        # 默认值不经过校验器，走到这里的 ``None`` 只可能是请求体里显式的 ``"title": null``。
        if value is None:
            raise ValueError("标题不能为 null")
        return value


# ── 出参 ──────────────────────────────────────────────────────────────────────


class PaperItemOut(CamelModel):
    question_id: UUID
    section_id: str
    score: float
    #: 这道题此刻是否仍是题库卡片；``false`` 时界面标「已不在题库」（R8）。
    in_bank: bool
    question: BankQuestionOut


class PaperOut(CamelModel):
    id: UUID
    folder_id: UUID | None
    title: str
    subtitle: str
    settings: PaperSettingsIO
    #: 卷面顺序（``position`` 升序）。
    items: list[PaperItemOut]
    total_score: float
    created_at: datetime
    updated_at: datetime


class PaperSummaryOut(CamelModel):
    """试卷库的一行。``subject``/``stage``/``presetKey``/``columns`` 取自设置（不合 v1 时为回落值）。"""

    id: UUID
    folder_id: UUID | None
    title: str
    subtitle: str
    subject: str
    stage: EducationStage
    preset_key: PaperPreset
    columns: Literal[1, 2]
    question_count: int
    total_score: float
    #: 被多少份作业引用；``> 0`` 时不能删除（``paper_assigned``）。
    assignment_count: int
    created_at: datetime
    updated_at: datetime


class PaperLibraryOut(CamelModel):
    folders: list[PaperFolderOut]
    #: ``updatedAt`` 降序。
    papers: list[PaperSummaryOut]


# ── 组装 ──────────────────────────────────────────────────────────────────────


def folder_out(folder: PaperFolder, paper_count: int) -> PaperFolderOut:
    return PaperFolderOut(id=folder.id, parent_id=folder.parent_id, name=folder.name, paper_count=paper_count)


def summary_out(summary: LibrarySummary) -> PaperSummaryOut:
    paper = summary.paper
    settings = paper_settings(paper)
    return PaperSummaryOut(
        id=paper.id,
        folder_id=paper.folder_id,
        title=paper.title,
        subtitle=paper.subtitle or "",
        subject=settings.subject,
        stage=settings.stage,
        preset_key=settings.preset_key,
        columns=settings.columns,
        question_count=summary.question_count,
        total_score=float(summary.total_score),
        assignment_count=summary.assignment_count,
        created_at=paper.created_at,
        updated_at=paper.updated_at,
    )


async def _item_questions(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> dict[UUID, Question]:
    """试卷条目引用的题：本租户或平台租户（R5：已进卷的题不看可见性，公共题下架后照常显示）。"""
    if not question_ids:
        return {}
    rows = await session.execute(
        select(Question).where(
            Question.tenant_id.in_(readable_tenant_ids(tenant_id)), Question.id.in_(list(question_ids))
        )
    )
    return {question.id: question for question in rows.scalars()}


async def build_paper_out(
    session: AsyncSession, storage: StoragePort, *, tenant_id: UUID, user_id: UUID | None, record: PaperRecord
) -> PaperOut:
    """``load_paper`` 的结果 → ``PaperOut``。查询条数固定：题目 1、``build_bank_questions`` 的固定几条、
    ``inBank`` 1。

    设置按 R2 宽容读取；条目的 ``section_id`` 不在板块里时归入第一个板块（``resolve_section``）。
    """
    paper = record.paper
    settings = paper_settings(paper)
    question_ids = [item.question_id for item in record.items]
    by_id = await _item_questions(session, tenant_id=tenant_id, question_ids=question_ids)
    # 外键 RESTRICT 保证条目引用的题都在；防御性地跳过找不到的（总分与条目保持一致）。
    items = [item for item in record.items if item.question_id in by_id]
    cards = await build_bank_questions(
        session,
        storage,
        tenant_id=tenant_id,
        user_id=user_id,
        questions=[by_id[item.question_id] for item in items],
    )
    in_bank = await in_bank_question_ids(
        session, tenant_id=tenant_id, user_id=user_id, question_ids=[item.question_id for item in items]
    )
    scores = [Decimal(str(item.score)) for item in items]
    return PaperOut(
        id=paper.id,
        folder_id=paper.folder_id,
        title=paper.title,
        subtitle=paper.subtitle or "",
        settings=settings_to_io(settings),
        items=[
            PaperItemOut(
                question_id=item.question_id,
                section_id=resolve_section(item.section_id, settings),
                score=float(score),
                in_bank=item.question_id in in_bank,
                question=card,
            )
            for item, score, card in zip(items, scores, cards, strict=True)
        ],
        total_score=float(sum(scores, Decimal(0))),
        created_at=paper.created_at,
        updated_at=paper.updated_at,
    )


# ── 智能补齐（R16）────────────────────────────────────────────────────────────


class SmartFillSectionIn(CamelModel):
    """请求里携带的板块状态——与 ``PaperSectionIO`` 同形状，缺 ``title``（算法用不到）。"""

    model_config = ConfigDict(extra="forbid")

    id: SectionId
    accepted_types: list[QuestionType] = Field(min_length=1, max_length=4)
    default_score: Score
    score_sequence: list[Score] = Field(default_factory=list, max_length=200)


class SmartFillIn(CamelModel):
    """无状态：收当前草稿（学科 / 学段 / 板块状态 / 已选条目），算出建议补进的题（R16）。"""

    model_config = ConfigDict(extra="forbid")

    subject: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20)]
    stage: EducationStage
    #: 目标补齐分，``1..1000``，默认 100（不是分值字段，不要求步长 0.5）。
    target_total: Annotated[float, Field(ge=1, le=1000, allow_inf_nan=False)] = 100
    sections: list[SmartFillSectionIn] = Field(min_length=1, max_length=12)
    items: list[PaperItemIn] = Field(default_factory=list, max_length=MAX_ITEMS)


class SmartFillAdditionOut(CamelModel):
    section_id: str
    score: float
    question: BankQuestionOut


class SmartFillOut(CamelModel):
    #: 顺序 = 分配计划顺序（先补空板块，再按板块顺序轮转）。
    additions: list[SmartFillAdditionOut]
    total: float
    target_total: float
    shortfall: float


async def build_smart_fill_out(
    session: AsyncSession,
    storage: StoragePort,
    *,
    tenant_id: UUID,
    user_id: UUID | None,
    payload: SmartFillIn,
) -> SmartFillOut:
    """R16 编排：当前总分（请求条目求和）→ 候选池（``load_fill_candidates``）→ 分配计划
    （``plan_smart_fill``）→ 补进的题卡（``cards_for_ids`` + ``build_bank_questions``，顺序 = 计划顺序）。
    """
    current_total = sum((_to_decimal(item.score) for item in payload.items), Decimal(0))
    target_total = _to_decimal(payload.target_total)
    sections = [
        FillSection(
            id=section.id,
            accepted_types=frozenset(section.accepted_types),
            default_score=_to_decimal(section.default_score),
            score_sequence=tuple(_to_decimal(score) for score in section.score_sequence),
            current_count=sum(1 for item in payload.items if item.section_id == section.id),
        )
        for section in payload.sections
    ]
    types = sorted(
        {accepted_type for section in payload.sections for accepted_type in section.accepted_types}
    )
    exclude_ids = [item.question_id for item in payload.items]
    candidates = await load_fill_candidates(
        session,
        tenant_id=tenant_id,
        user_id=user_id,
        subject=payload.subject,
        stage=payload.stage,
        types=types,
        exclude_question_ids=exclude_ids,
    )
    plan = plan_smart_fill(
        sections=sections,
        current_total=current_total,
        target_total=target_total,
        candidates=candidates,
        max_additions=MAX_ITEMS - len(payload.items),
    )
    picked_ids = [addition.question_id for addition in plan.additions]
    picked = await cards_for_ids(session, tenant_id=tenant_id, user_id=user_id, ids=picked_ids)
    by_id = {question.id: question for question in picked}
    ordered_questions = [by_id[addition.question_id] for addition in plan.additions]
    cards = await build_bank_questions(
        session, storage, tenant_id=tenant_id, user_id=user_id, questions=ordered_questions
    )
    return SmartFillOut(
        additions=[
            SmartFillAdditionOut(section_id=addition.section_id, score=float(addition.score), question=card)
            for addition, card in zip(plan.additions, cards, strict=True)
        ],
        total=float(plan.total),
        target_total=float(target_total),
        shortfall=float(plan.shortfall),
    )


# ── 打印数据（R12，Task 6）────────────────────────────────────────────────────


class PrintOptionOut(CamelModel):
    key: str
    content: str


class PrintAssetOut(CamelModel):
    id: UUID
    role: AssetRole
    option_key: str | None
    label: str
    #: 现场签发、600 秒有效期（``PRINT_PRESIGN_TTL_SECONDS``）；学生卷不会给答案图签名——
    #: 剥完变体之后才收集 key，答案图在剥的那一步就已经不在列表里了，不是「签了但不给」。
    url: str | None
    width: int | None
    height: int | None


class PrintItemOut(CamelModel):
    question_id: UUID
    section_id: str
    score: float
    type: QuestionType
    stem: str
    options: list[PrintOptionOut]
    answer: str | None
    analysis: str | None
    answer_status: AnswerStatus
    material_id: UUID | None
    #: ``position, created_at, id`` 序（``print_repository.load_print_rows``）。
    assets: list[PrintAssetOut]


class PrintMaterialAssetOut(CamelModel):
    id: UUID
    label: str
    url: str | None
    width: int | None
    height: int | None


class PrintMaterialOut(CamelModel):
    #: 解析卷（``answers``）``content`` 为 ``null``、``assets`` 为空——前端按材料分组打印
    #: 「阅读材料（第 x～y 题）」标题，不印正文与材料图（D2）。
    id: UUID
    content: str | None
    assets: list[PrintMaterialAssetOut]


class PaperPrintDataOut(CamelModel):
    id: UUID
    variant: PrintVariant
    title: str
    subtitle: str
    settings: PaperSettingsIO
    #: 卷面顺序（``paper_items.position`` 升序）。
    items: list[PrintItemOut]
    #: 按材料在卷面上第一次出现的顺序。
    materials: list[PrintMaterialOut]


def _print_asset_out(asset: PrintAsset, url_by_key: dict[str, str | None]) -> PrintAssetOut:
    return PrintAssetOut(
        id=asset.id,
        role=asset.role,
        option_key=asset.option_key,
        label=asset.label,
        url=url_by_key.get(asset.storage_key),
        width=asset.width,
        height=asset.height,
    )


def _print_material_asset_out(asset: PrintAsset, url_by_key: dict[str, str | None]) -> PrintMaterialAssetOut:
    return PrintMaterialAssetOut(
        id=asset.id,
        label=asset.label,
        url=url_by_key.get(asset.storage_key),
        width=asset.width,
        height=asset.height,
    )


async def build_print_data(
    session: AsyncSession,
    storage: StoragePort,
    *,
    tenant_id: UUID,
    paper_id: UUID,
    variant: PrintVariant,
) -> PaperPrintDataOut:
    """``load_print_rows`` → ``strip_for_variant`` → **剥完之后**才收集 key 并签名（学生卷因此不会给
    答案图签出一条能用的 URL，不只是前端不显示）→ 组装 §4.2 的模型（``settings`` 经
    ``settings_from_stored``——已经由 ``load_print_rows``/``load_paper`` 读出的 ``PaperRecord`` 走
    ``paper_settings()``；条目 ``sectionId`` 经 ``resolve_section``）。不存在 / 跨租户 →
    ``NotFoundError``（``load_paper``）。
    """
    record, items, materials = await load_print_rows(session, tenant_id=tenant_id, paper_id=paper_id)
    stripped_items, stripped_materials = strip_for_variant(items, materials, variant)
    settings = paper_settings(record.paper)

    keys: list[str | None] = [asset.storage_key for item in stripped_items for asset in item.assets]
    keys.extend(asset.storage_key for material in stripped_materials for asset in material.assets)
    urls = await sign_document_download_urls(
        session, storage, tenant_id=tenant_id, keys=keys, expires=PRINT_PRESIGN_TTL_SECONDS
    )
    url_by_key = {key: url for key, url in zip(keys, urls, strict=True) if key is not None}

    return PaperPrintDataOut(
        id=record.paper.id,
        variant=variant,
        title=record.paper.title,
        subtitle=record.paper.subtitle or "",
        settings=settings_to_io(settings),
        items=[
            PrintItemOut(
                question_id=item.question_id,
                section_id=resolve_section(item.section_id, settings),
                score=float(item.score),
                type=item.type,
                stem=item.stem,
                options=[PrintOptionOut(key=key, content=content) for key, content in item.options],
                answer=item.answer,
                analysis=item.analysis,
                answer_status=item.answer_status,
                material_id=item.material_id,
                assets=[_print_asset_out(asset, url_by_key) for asset in item.assets],
            )
            for item in stripped_items
        ],
        materials=[
            PrintMaterialOut(
                id=material.id,
                content=material.content,
                assets=[_print_material_asset_out(asset, url_by_key) for asset in material.assets],
            )
            for material in stripped_materials
        ],
    )


__all__ = [
    "PaperCreateIn",
    "PaperFolderOut",
    "PaperItemIn",
    "PaperItemOut",
    "PaperLibraryOut",
    "PaperMetaIn",
    "PaperOut",
    "PaperPrintDataOut",
    "PaperSectionIO",
    "PaperSettingsIO",
    "PaperSummaryOut",
    "PaperWriteIn",
    "PrintAssetOut",
    "PrintItemOut",
    "PrintMaterialAssetOut",
    "PrintMaterialOut",
    "PrintOptionOut",
    "Score",
    "SmartFillAdditionOut",
    "SmartFillIn",
    "SmartFillOut",
    "SmartFillSectionIn",
    "build_paper_out",
    "build_print_data",
    "build_smart_fill_out",
    "folder_out",
    "settings_from_io",
    "settings_to_io",
    "summary_out",
]
