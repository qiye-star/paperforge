"""题库检索与总览聚合的数据库读取（docs/rebuild/11 Task 7，R4/R5/R18/R22）。

规则（哨兵值、``LIKE`` 转义、学段匹配式）在 ``jianti_domains.bank.search``；卡片 / 题库谓词在
``jianti_adapters.bank.question_groups``（与 ``listQuestions``、文件夹计数同一份）。这里只拼 SQL、取数：

- **卡片**（R18）＝不在合并组里的题 + 各组主版本，且「在题库里」（``approved`` 且文档 ``complete``）。卡片的
  学科、年级、地区、教材、题型、文件夹、有无答案、文本检索都取**主版本自己那一行及其文档**；只有
  ``documentId`` 按组成员判定（``in_group_with_document``）。
- **学科**＝``COALESCE(节学科, 文档学科)``（决策 18/30 多学科卷），空串当空；学科或年级为空的题在任何
  教学范围里都显示（R5）。
- **聚合**（``stats`` 除外）只按教学范围（学科 + 学段）算，不含其余筛选；``stats`` 不看教学范围。
- **可见性**（docs/plan/14 A5）：一切「题库里的题」都先过 ``jianti_adapters.bank.visibility`` 的单一谓词
  （自己创建 ∪ 本校 ``school`` ∪ 平台 ``public``），卡片按 ``visible_card_condition`` 取这位调用方的卡片；
  标签 / 材料 / 题图这些附属行跟着题目自己的租户走（``X.tenant_id == Question.tenant_id``）。
- **排序**：``文档上传时间 DESC, 节序, 页码, length(题号), 题号, id``——可移植的自然序，替代旧
  ``CAST(number AS INTEGER)``（PostgreSQL 遇到 ``"1-1"`` 会直接报错）。

每个函数的查询条数固定、不随结果行数增长（``/bank/overview`` 每次防抖后的按键都会打一次）。
标签、分面值、文件夹名的排序在 Python 里做（码点序 / ``str.lower``），不交给数据库排序规则（R12：
PostgreSQL 库的排序规则可能是 ``zh_CN``，与 SQLite 的二进制序不同）。
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final
from uuid import UUID

from sqlalchemy import ColumnElement, Select, and_, exists, func, literal_column, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import in_bank_condition, in_group_with_document
from jianti_adapters.bank.visibility import (
    BankVisibilityScope,
    question_visible_condition,
    readable_tenant_ids,
    visibility_scope_condition,
    visible_card_condition,
)
from jianti_adapters.db.enums import AnswerStatus, DocumentStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionFolder,
    QuestionMaterial,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import Paper
from jianti_domains.bank.profile import DEFAULT_PROFILE, TeacherProfile
from jianti_domains.bank.search import UNFILED, UNSET, escape_like, stage_grade_patterns
from jianti_domains.bank.variation_hash import sorted_tag_names
from jianti_domains.taxonomy import EducationStage

#: 分面条数上限（旧 ``getBankData``：地区 ``LIMIT 40``、教材 ``LIMIT 30``，年级不限）。
REGION_FACET_LIMIT: Final = 40
TEXTBOOK_FACET_LIMIT: Final = 30

_LIKE_ESCAPE: Final = "\\"
#: 空串字面量内联进 SQL，不走绑定参数：``NULLIF(x, '')`` 同时出现在 SELECT 与 GROUP BY 里时，PostgreSQL
#: 要求两处表达式逐字相同，两个 ``$n`` 占位符会被当成不同表达式（"must appear in the GROUP BY clause"）。
_EMPTY: Final[ColumnElement[str]] = literal_column("''")


# ── 检索参数 ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class BankScope:
    """教学范围：聚合（标签、来源、文件夹计数、分面）只看这两项。"""

    subject: str | None = None
    stage: EducationStage | None = None


@dataclass(frozen=True, slots=True)
class BankQuery:
    """``GET /bank/overview`` 的筛选（对应 ``BankOverviewParams``，R4：固定的、类型化的一组）。

    ``grade``/``region``/``textbook`` 取 ``UNSET`` 时匹配「未设置」（``NULL`` 或空串）；``folder_id`` 是文件夹
    id 或 ``UNFILED``；``q`` 在 trim 之后为空就不检索。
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
    folder_id: UUID | str | None = None
    answer_status: AnswerStatus | None = None
    page: int = 1
    page_size: int = 30
    #: 来源范围（docs/plan/14 D1）：``mine`` / ``school`` / ``public`` / ``all``（默认，A5 口径）。
    #: 只收窄列表；
    #: 统计与聚合（标签、来源、文件夹、分面）不看它。
    visibility_scope: BankVisibilityScope = "all"

    @property
    def scope(self) -> BankScope:
        return BankScope(subject=self.subject, stage=self.stage)


# ── SQL 片段 ──────────────────────────────────────────────────────────────────


def _subject() -> ColumnElement[Any]:
    """题目的学科：节学科优先，回退文档学科；空串当空（否则空串节学科会把文档学科挡住，哪个范围都看不见）。"""
    return func.coalesce(func.nullif(DocumentSection.subject, _EMPTY), func.nullif(Document.subject, _EMPTY))


def _contains(fragment: str) -> str:
    return f"%{escape_like(fragment)}%"


def _joined[T: tuple[Any, ...]](stmt: Select[T]) -> Select[T]:
    """卡片查询的 FROM：``questions ⋈ documents ⋈ document_sections``（节是 NOT NULL 外键，内连接不丢行）。"""
    return stmt.join(Document, Document.id == Question.document_id).join(
        DocumentSection, DocumentSection.id == Question.section_id
    )


def _card_conditions(tenant_id: UUID, user_id: UUID | None) -> list[ColumnElement[bool]]:
    """调用方（``tenant_id`` 里的 ``user_id``）的题库卡片：可见（A5 单一谓词）+ 在题库里 + 这位调用方的卡片
    。"""
    return [
        question_visible_condition(tenant_id, user_id),
        in_bank_condition(),
        visible_card_condition(tenant_id, user_id),
    ]


def _stage_condition(stage: EducationStage) -> ColumnElement[bool]:
    """学段 → 年级 ``LIKE``；年级为空（``NULL`` 或空串）的题任何学段都命中（R5）。"""
    patterns = stage_grade_patterns(stage)
    grade = Document.grade
    parts: list[ColumnElement[bool]] = []
    if patterns.any_of:
        parts.append(or_(*(grade.like(_contains(x), escape=_LIKE_ESCAPE) for x in patterns.any_of)))
    parts.extend(grade.not_like(_contains(x), escape=_LIKE_ESCAPE) for x in patterns.none_of)
    return or_(grade.is_(None), grade == _EMPTY, and_(*parts))


def _strict_stage_condition(stage: EducationStage) -> ColumnElement[bool]:
    """学段 → 年级 ``LIKE``，**严格**：年级为空的题不命中（智能补齐候选池专用，R16）。

    与 ``_stage_condition``（题库检索用，空年级在任何学段都显示，R5）刻意不同——补题宁缺毋滥。
    """
    patterns = stage_grade_patterns(stage)
    grade = Document.grade
    parts: list[ColumnElement[bool]] = []
    if patterns.any_of:
        parts.append(or_(*(grade.like(_contains(x), escape=_LIKE_ESCAPE) for x in patterns.any_of)))
    parts.extend(grade.not_like(_contains(x), escape=_LIKE_ESCAPE) for x in patterns.none_of)
    return and_(grade.is_not(None), grade != _EMPTY, *parts)


def question_subject() -> ColumnElement[Any]:
    """题目的学科表达式（``COALESCE(节学科, 文档学科)``，空串当空）。调用方负责 join ``documents`` 与
    ``document_sections``（同 ``_joined``）。docs/plan/13 Task 8 的练习选项（学科列表）用。
    """
    return _subject()


def strict_scope_conditions(
    *, subject: str | None, stage: EducationStage | None
) -> list[ColumnElement[bool]]:
    """严格的教学范围：学科**严格等于**、年级**非空且**属于学段；为 ``None`` 的一项不加条件。

    智能补齐（R16，``fill_pool_conditions``）与 docs/plan/13 的自主练习（R14「按学段学科」）共用——两者都是
    「替用户挑题」，宁缺毋滥；题库检索自己浏览时才用宽松口径（``_scope_conditions``，R5）。
    """
    conditions: list[ColumnElement[bool]] = []
    if subject is not None:
        conditions.append(_subject() == subject)
    if stage is not None:
        conditions.append(_strict_stage_condition(stage))
    return conditions


def fill_pool_conditions(
    tenant_id: UUID, *, user_id: UUID | None, subject: str, stage: EducationStage
) -> list[ColumnElement[bool]]:
    """智能补齐候选池（R16）：卡片 + 学科**严格等于** + 年级**非空且**属于学段 + 不带材料。

    与题库检索的教学范围（``_scope_conditions``：空学科 / 空年级在任何范围都显示）不同——
    补题不该把「学科/年级没填」的题也塞进来。
    """
    return [
        *_card_conditions(tenant_id, user_id),
        *strict_scope_conditions(subject=subject, stage=stage),
        Question.material_id.is_(None),
    ]


def _scope_conditions(scope: BankScope) -> list[ColumnElement[bool]]:
    conditions: list[ColumnElement[bool]] = []
    if scope.subject is not None:
        subject = _subject()
        conditions.append(or_(subject == scope.subject, subject.is_(None)))
    if scope.stage is not None:
        conditions.append(_stage_condition(scope.stage))
    return conditions


def _exact_or_unset(column: Any, value: str) -> ColumnElement[bool]:
    if value == UNSET:
        return or_(column.is_(None), column == _EMPTY)
    return column == value  # type: ignore[no-any-return]


def _has_tag(name_condition: ColumnElement[bool]) -> ColumnElement[bool]:
    """题目挂着满足条件的标签。标签行与题目同租户（平台公共题的标签在平台租户里）。"""
    return exists(
        select(QuestionTag.question_id)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(
            QuestionTag.tenant_id == Question.tenant_id,
            QuestionTag.question_id == Question.id,
            name_condition,
        )
    )


def _text_condition(term: str) -> ColumnElement[bool]:
    """旧 ``searchApprovedQuestions`` 的 11 个字段 + 材料正文（10d 增补）。

    ``ILIKE``，检索词里的 ``%``/``_`` 当字面量（``escape_like`` + ``ESCAPE '\\'``）。
    """
    pattern = _contains(term)

    def hit(column: Any) -> ColumnElement[bool]:
        return column.ilike(pattern, escape=_LIKE_ESCAPE)  # type: ignore[no-any-return]

    material_hit = exists(
        select(QuestionMaterial.id).where(
            QuestionMaterial.tenant_id == Question.tenant_id,
            QuestionMaterial.id == Question.material_id,
            hit(QuestionMaterial.content),
        )
    )
    return or_(
        hit(Question.stem),
        hit(Question.answer),
        hit(Question.analysis),
        hit(Document.name),
        hit(_subject()),
        hit(Document.grade),
        hit(Document.source_exam_type),
        hit(Document.source_region),
        hit(Document.source_school),
        hit(Document.source_textbook),
        material_hit,
        _has_tag(hit(Tag.name)),
    )


def _filter_conditions(query: BankQuery) -> list[ColumnElement[bool]]:
    conditions = _scope_conditions(query.scope)
    if query.type is not None:
        conditions.append(Question.type == query.type)
    if query.document_id is not None:
        conditions.append(in_group_with_document(query.document_id))
    for column, value in (
        (Document.grade, query.grade),
        (Document.source_region, query.region),
        (Document.source_textbook, query.textbook),
    ):
        if value is not None:
            conditions.append(_exact_or_unset(column, value))
    if query.folder_id == UNFILED:
        conditions.append(Question.folder_id.is_(None))
    elif query.folder_id is not None:
        conditions.append(Question.folder_id == query.folder_id)
    if query.tag is not None:
        conditions.append(_has_tag(Tag.name == query.tag))
    if query.answer_status is not None:
        conditions.append(Question.answer_status == query.answer_status)
    term = (query.q or "").strip()
    if term:
        conditions.append(_text_condition(term))
    return conditions


#: 可移植的自然序（见模块说明）：``length(number)`` 让 ``"2"`` 排在 ``"10"`` 前面，不做数值转换。
_CARD_ORDER: Final = (
    Document.created_at.desc(),
    DocumentSection.ordinal,
    Question.page_number,
    func.length(Question.number),
    Question.number,
    Question.id,
)


# ── 列表 ──────────────────────────────────────────────────────────────────────


async def search_cards(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, query: BankQuery
) -> tuple[list[Question], int]:
    """一页卡片 + 命中总数（两条查询）。"""
    where = [
        *_card_conditions(tenant_id, user_id),
        visibility_scope_condition(query.visibility_scope, tenant_id, user_id),
        *_filter_conditions(query),
    ]
    total = (
        await session.execute(_joined(select(func.count()).select_from(Question)).where(*where))
    ).scalar_one()
    rows = (
        await session.execute(
            _joined(select(Question))
            .where(*where)
            .order_by(*_CARD_ORDER)
            .offset((query.page - 1) * query.page_size)
            .limit(query.page_size)
        )
    ).scalars()
    return list(rows), int(total)


async def list_cards(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, limit: int
) -> list[Question]:
    """全部卡片（组卷选题用，``listApprovedQuestions`` 不带 ids），检索同一排序，最多 ``limit`` 张。"""
    rows = await session.execute(
        _joined(select(Question))
        .where(*_card_conditions(tenant_id, user_id))
        .order_by(*_CARD_ORDER)
        .limit(limit)
    )
    return list(rows.scalars())


async def cards_for_ids(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, ids: Sequence[UUID]
) -> list[Question]:
    """按 ``ids`` 顺序取调用方的卡片（R22）：组内的题换成这个组对调用方的卡片（``visible_card_condition``：
    主版本
    可见就是主版本）、去重（保留首次出现的位置），跳过不存在、不可见或不在题库里的。

    两条查询：先取每个 id 所在的组，再按「id 本身或同组」取调用方的卡片。
    """
    if not ids:
        return []
    requested = list(dict.fromkeys(ids))
    mapping: dict[UUID, UUID | None] = {
        question_id: group_id
        for question_id, group_id in (
            await session.execute(
                select(Question.id, Question.merge_group_id).where(
                    Question.tenant_id.in_(readable_tenant_ids(tenant_id)), Question.id.in_(requested)
                )
            )
        ).all()
    }
    if not mapping:
        return []
    group_ids = list({group_id for group_id in mapping.values() if group_id is not None})
    scope: ColumnElement[bool] = Question.id.in_(list(mapping))
    if group_ids:
        scope = or_(scope, Question.merge_group_id.in_(group_ids))
    rows = await session.execute(
        select(Question)
        .join(Document, Document.id == Question.document_id)
        .where(*_card_conditions(tenant_id, user_id), scope)
    )
    by_id: dict[UUID, Question] = {}
    by_group: dict[UUID, Question] = {}
    for row in rows.scalars():
        by_id[row.id] = row
        if row.merge_group_id is not None:
            by_group[row.merge_group_id] = row
    cards: dict[UUID, Question] = {}
    for question_id in ids:
        if question_id not in mapping:
            continue
        group_id = mapping[question_id]
        card = by_group.get(group_id) if group_id is not None else by_id.get(question_id)
        if card is not None:
            cards.setdefault(card.id, card)
    return list(cards.values())


# ── 总览聚合 ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class BankStats:
    #: 调用方可见的、任何状态的题目行数（含待审、未入库文档里的题、变式题）。
    total: int
    #: 题库卡片数。
    approved: int
    #: 自己带题图（任何 role）的卡片数。
    with_assets: int
    papers: int


async def bank_stats(session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None) -> BankStats:
    """调用方可见范围内的统计（R5 的「全租户」在 A5 之后收窄为可见的题；试卷数仍是全租户），一条查询里的四个
    标量子查询。"""

    def cards() -> Select[tuple[int]]:
        return (
            select(func.count())
            .select_from(Question)
            .join(Document, Document.id == Question.document_id)
            .where(*_card_conditions(tenant_id, user_id))
        )

    total = select(func.count()).select_from(Question).where(question_visible_condition(tenant_id, user_id))
    with_assets = cards().where(
        exists(
            select(QuestionAsset.id).where(
                QuestionAsset.tenant_id == Question.tenant_id, QuestionAsset.question_id == Question.id
            )
        )
    )
    papers = select(func.count()).select_from(Paper).where(Paper.tenant_id == tenant_id)
    row = (
        await session.execute(
            select(
                total.scalar_subquery(),
                cards().scalar_subquery(),
                with_assets.scalar_subquery(),
                papers.scalar_subquery(),
            )
        )
    ).one()
    return BankStats(total=int(row[0]), approved=int(row[1]), with_assets=int(row[2]), papers=int(row[3]))


async def scope_tag_names(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, scope: BankScope
) -> list[str]:
    """教学范围内调用方卡片上挂着的标签名（去重，码点序）。"""
    stmt = _joined(
        select(Tag.name)
        .distinct()
        .select_from(QuestionTag)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .join(Question, Question.id == QuestionTag.question_id)
    ).where(
        QuestionTag.tenant_id == Question.tenant_id,
        *_card_conditions(tenant_id, user_id),
        *_scope_conditions(scope),
    )
    return sorted_tag_names((await session.execute(stmt)).scalars())


@dataclass(frozen=True, slots=True)
class SourceDocument:
    id: UUID
    name: str
    year: int | None
    exam_type: str | None
    region: str | None
    textbook: str | None
    school: str | None


async def scope_sources(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, scope: BankScope
) -> list[SourceDocument]:
    """「来源」筛选的选项：有调用方可见、在题库里、且落在教学范围内的题的文档，上传时间倒序（平台公共题的文档
    也在里面）。

    按**题**而不是按卡片：组内非主版本所在的文档也在里面——「来源」筛选按组成员命中（``in_group_with_document``），
    选了那份文档，列表里出现的是它所在组的主版本卡片。
    """
    has_question = exists(
        select(Question.id)
        .join(DocumentSection, DocumentSection.id == Question.section_id)
        .where(
            question_visible_condition(tenant_id, user_id),
            Question.document_id == Document.id,
            Question.status == QuestionStatus.APPROVED,
            *_scope_conditions(scope),
        )
    )
    rows = await session.execute(
        select(
            Document.id,
            Document.name,
            Document.source_year,
            Document.source_exam_type,
            Document.source_region,
            Document.source_textbook,
            Document.source_school,
        )
        .where(
            Document.tenant_id.in_(readable_tenant_ids(tenant_id)),
            Document.status == DocumentStatus.COMPLETE,
            has_question,
        )
        .order_by(Document.created_at.desc(), Document.id)
    )
    return [
        SourceDocument(
            id=row[0],
            name=row[1],
            year=row[2],
            exam_type=row[3],
            region=row[4],
            textbook=row[5],
            school=row[6],
        )
        for row in rows.all()
    ]


@dataclass(frozen=True, slots=True)
class FolderCount:
    id: UUID
    parent_id: UUID | None
    name: str
    #: 教学范围内**直属**这个文件夹的卡片数（子文件夹里的不算）。
    question_count: int


async def scope_folders(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, scope: BankScope
) -> list[FolderCount]:
    """本租户全部文件夹 + 直属的调用方卡片数（教学范围内），按名称 ``lower()`` 排序。一条查询。"""
    counts = (
        _joined(select(Question.folder_id.label("folder_id"), func.count().label("n")).select_from(Question))
        .where(
            *_card_conditions(tenant_id, user_id), *_scope_conditions(scope), Question.folder_id.is_not(None)
        )
        .group_by(Question.folder_id)
        .subquery()
    )
    rows = await session.execute(
        select(QuestionFolder.id, QuestionFolder.parent_id, QuestionFolder.name, func.coalesce(counts.c.n, 0))
        .outerjoin(counts, counts.c.folder_id == QuestionFolder.id)
        .where(QuestionFolder.tenant_id == tenant_id)
    )
    folders = [
        FolderCount(id=row[0], parent_id=row[1], name=row[2], question_count=int(row[3]))
        for row in rows.all()
    ]
    return sorted(folders, key=lambda folder: (folder.name.lower(), str(folder.id)))


@dataclass(frozen=True, slots=True)
class FacetBucket:
    #: ``None`` = 未设置（``NULL`` 与空串合成一个桶）。
    value: str | None
    count: int


@dataclass(frozen=True, slots=True)
class BankFacets:
    grades: list[FacetBucket] = field(default_factory=list)
    regions: list[FacetBucket] = field(default_factory=list)
    textbooks: list[FacetBucket] = field(default_factory=list)


def _ranked(counter: Counter[str | None], limit: int | None) -> list[FacetBucket]:
    """``count DESC, value``（码点序，「未设置」桶排在同数目的有值桶之后），再截前 ``limit`` 个。"""
    ordered = sorted(counter.items(), key=lambda item: (-item[1], item[0] is None, item[0] or ""))
    return [FacetBucket(value=value, count=count) for value, count in ordered[:limit]]


async def scope_facets(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, scope: BankScope
) -> BankFacets:
    """智能目录的三个分面（按卡片计、教学范围内）。

    一条 ``GROUP BY (年级, 地区, 教材)``，在 Python 里拆成三份——组合数很少，比三条查询省。
    """
    grade = func.nullif(Document.grade, _EMPTY)
    region = func.nullif(Document.source_region, _EMPTY)
    textbook = func.nullif(Document.source_textbook, _EMPTY)
    rows = await session.execute(
        _joined(select(grade, region, textbook, func.count()).select_from(Question))
        .where(*_card_conditions(tenant_id, user_id), *_scope_conditions(scope))
        .group_by(grade, region, textbook)
    )
    grades: Counter[str | None] = Counter()
    regions: Counter[str | None] = Counter()
    textbooks: Counter[str | None] = Counter()
    for grade_value, region_value, textbook_value, count in rows.all():
        grades[grade_value] += int(count)
        regions[region_value] += int(count)
        textbooks[textbook_value] += int(count)
    return BankFacets(
        grades=_ranked(grades, None),
        regions=_ranked(regions, REGION_FACET_LIMIT),
        textbooks=_ranked(textbooks, TEXTBOOK_FACET_LIMIT),
    )


async def load_teacher_profile(session: AsyncSession, *, tenant_id: UUID) -> TeacherProfile:
    """当前租户的教师档案（R2，租户级），**只读**——总览与变式可用标签（Task 9）共用。

    没有 ``tenant_settings`` 行就回缺省档案，不 get-or-create（GET 不写库，照 ``routers/tenant.py`` 的说明）；
    某一列为空也回那一列的缺省值（旧 ``row?.region ?? "全国"``）。
    """
    row = await session.get(TenantSettings, tenant_id)
    if row is None:
        return DEFAULT_PROFILE
    return TeacherProfile(
        region=row.preferred_region if row.preferred_region is not None else DEFAULT_PROFILE.region,
        textbook=row.preferred_textbook if row.preferred_textbook is not None else DEFAULT_PROFILE.textbook,
        grades=tuple(grade for grade in row.preferred_grades or () if isinstance(grade, str)),
    )


# ── 卡片详情（``bank_schemas.build_bank_questions`` 用）────────────────────────


@dataclass(frozen=True, slots=True)
class CardDocument:
    """卡片自己的文档（与节学科）——题卡上的来源信息、``origin``、「在题库里」判定都从这里来。"""

    document_id: UUID
    name: str
    #: ``COALESCE(节学科, 文档学科)``，空串当空。
    subject: str | None
    grade: str | None
    year: int | None
    exam_type: str | None
    region: str | None
    textbook: str | None
    school: str | None
    mime_type: str
    status: DocumentStatus
    source_removed_at: datetime | None


@dataclass(frozen=True, slots=True)
class CardMaterial:
    id: UUID
    content: str
    #: ``position, created_at, id`` 序。
    assets: tuple[MaterialAsset, ...]
    #: 同一则材料下、在题库里的**卡片** id，按 ``material_order``。
    member_question_ids: tuple[UUID, ...]


@dataclass(frozen=True, slots=True)
class CardDetails:
    #: 按 ``section_id`` 索引（题目的 ``section_id`` → 它的节与文档）。
    documents: dict[UUID, CardDocument]
    #: 按题目 id；每道题的资产按 ``position, created_at, id``。
    assets: dict[UUID, list[QuestionAsset]]
    materials: dict[UUID, CardMaterial]


async def load_card_details(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, questions: Sequence[Question]
) -> CardDetails:
    """一批题的文档与节、题图、材料（正文、材料图、同材料的调用方卡片）。

    ``questions`` 已经由调用方按可见性（题库）或引用（试卷条目，R5）选过；附属行按 ``readable_tenant_ids``
    取——平台公共题的节、题图、材料都在平台租户里。

    查询条数固定：文档 1 + 题图 1，有材料时再加材料 / 材料图 / 同材料卡片 3 条——与这批有多少道题无关。
    """
    if not questions:
        return CardDetails(documents={}, assets={}, materials={})
    readable = readable_tenant_ids(tenant_id)
    question_ids = [question.id for question in questions]
    section_ids = list({question.section_id for question in questions})
    document_rows = await session.execute(
        select(
            DocumentSection.id,
            DocumentSection.subject,
            Document.id,
            Document.name,
            Document.subject,
            Document.grade,
            Document.source_year,
            Document.source_exam_type,
            Document.source_region,
            Document.source_textbook,
            Document.source_school,
            Document.mime_type,
            Document.status,
            Document.source_removed_at,
        )
        .join(Document, Document.id == DocumentSection.document_id)
        .where(DocumentSection.tenant_id.in_(readable), DocumentSection.id.in_(section_ids))
    )
    documents = {
        row[0]: CardDocument(
            document_id=row[2],
            name=row[3],
            subject=row[1] or row[4] or None,
            grade=row[5],
            year=row[6],
            exam_type=row[7],
            region=row[8],
            textbook=row[9],
            school=row[10],
            mime_type=row[11],
            status=row[12],
            source_removed_at=row[13],
        )
        for row in document_rows.all()
    }

    assets: dict[UUID, list[QuestionAsset]] = {}
    asset_rows = await session.execute(
        select(QuestionAsset)
        .where(QuestionAsset.tenant_id.in_(readable), QuestionAsset.question_id.in_(question_ids))
        .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
    )
    for asset in asset_rows.scalars():
        assets.setdefault(asset.question_id, []).append(asset)

    material_ids = list({question.material_id for question in questions if question.material_id is not None})
    return CardDetails(
        documents=documents,
        assets=assets,
        materials=await _load_materials(
            session, tenant_id=tenant_id, user_id=user_id, material_ids=material_ids
        ),
    )


async def _load_materials(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID | None, material_ids: list[UUID]
) -> dict[UUID, CardMaterial]:
    if not material_ids:
        return {}
    readable = readable_tenant_ids(tenant_id)
    content_rows = await session.execute(
        select(QuestionMaterial.id, QuestionMaterial.content).where(
            QuestionMaterial.tenant_id.in_(readable), QuestionMaterial.id.in_(material_ids)
        )
    )
    contents = {material_id: content for material_id, content in content_rows.all()}
    material_assets: dict[UUID, list[MaterialAsset]] = {}
    for asset in (
        await session.execute(
            select(MaterialAsset)
            .where(MaterialAsset.tenant_id.in_(readable), MaterialAsset.material_id.in_(material_ids))
            .order_by(MaterialAsset.position, MaterialAsset.created_at, MaterialAsset.id)
        )
    ).scalars():
        material_assets.setdefault(asset.material_id, []).append(asset)
    member_rows = (
        await session.execute(
            select(Question.material_id, Question.material_order, Question.id)
            .join(Document, Document.id == Question.document_id)
            .where(*_card_conditions(tenant_id, user_id), Question.material_id.in_(material_ids))
        )
    ).all()
    members: dict[UUID, list[tuple[int | None, UUID]]] = {}
    for material_id, material_order, question_id in member_rows:
        if material_id is not None:
            members.setdefault(material_id, []).append((material_order, question_id))
    return {
        material_id: CardMaterial(
            id=material_id,
            content=content,
            assets=tuple(material_assets.get(material_id, ())),
            member_question_ids=tuple(
                question_id
                for _order, question_id in sorted(
                    members.get(material_id, ()),
                    key=lambda item: (item[0] is None, item[0] or 0, str(item[1])),
                )
            ),
        )
        for material_id, content in contents.items()
    }


__all__ = [
    "REGION_FACET_LIMIT",
    "TEXTBOOK_FACET_LIMIT",
    "BankFacets",
    "BankQuery",
    "BankScope",
    "BankStats",
    "CardDetails",
    "CardDocument",
    "CardMaterial",
    "FacetBucket",
    "FolderCount",
    "SourceDocument",
    "bank_stats",
    "cards_for_ids",
    "fill_pool_conditions",
    "list_cards",
    "load_card_details",
    "load_teacher_profile",
    "question_subject",
    "scope_facets",
    "scope_folders",
    "scope_sources",
    "scope_tag_names",
    "search_cards",
    "strict_scope_conditions",
]
