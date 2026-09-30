"""题目的公共响应模型 ``QuestionOut`` 及其组装（标签 + 来源）。

从 ``routers/questions.py`` 原样挪出（docs/rebuild/11 Task 7），为了拆掉一条 import 环：
``jianti_api.bank_schemas`` 的 ``BankQuestionOut`` 要在**定义时**继承 ``QuestionOut``，
而 ``routers/bank.py``、``routers/questions.py`` 又要在定义时拿 ``BankQuestionOut`` 当
``response_model``。``QuestionOut`` 留在路由模块里时，先 ``import jianti_api.bank_schemas``
会先跑 ``jianti_api.routers/__init__``（它 import 全部路由）→ ``routers/bank.py`` → 回头
import 还没初始化完的 ``bank_schemas``，直接 ``ImportError``。模型放进一个不 import 任何
路由的模块，环就没有了。

内容逐字未改；``routers/questions.py`` 把这些名字原样重新导出，``documents.py``/``tags.py``/
``papers.py`` 里既有的 ``from jianti_api.routers.questions import QuestionOut`` 不用动。
OpenAPI 的 schema 名只取类名（撞名时才加模块前缀），挪模块不改变契约。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import Provenance, SourceRow, load_provenance
from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.enums import AnswerStatus, QuestionStatus, QuestionType, QuestionVisibility, TagSource
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_api.schemas import CamelModel
from jianti_core.types import TenantContext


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
    #: 10d §四：``ai`` = 识题后的标签分类直接挂上的，``manual`` = 教师挂的（含采纳的「AI 建议」）。
    #: 词表读取（``GET /tags``）没有"谁挂的"这回事，恒为 ``manual``。
    source: TagSource = TagSource.MANUAL


class QuestionGeneratedFromOut(CamelModel):
    """变式题是从哪道题生成的：父题现在所在的文档、节与题号。"""

    document_name: str
    section_label: str
    number: str


class QuestionSourceOut(CamelModel):
    """10f §4.5（决策 43）：一道题的来源——哪份文档、哪一节、第几题、什么时候上传的。

    副本可能同名，只有上传时间分得开，所以 ``uploadedAt`` 始终给出（显示规则见 ``@jianti/domain``
    的 ``formatQuestionSource``）。``origin = generated`` 的来源是变式采用时合成的文档：没有原卷、没有审核台，
    ``uploadedAt`` 是采用时间，显示时用 ``generatedFrom`` 写出处。
    """

    question_id: UUID
    document_id: UUID
    document_name: str
    section_label: str
    number: str
    uploaded_at: datetime
    #: 原卷 PDF 已被「只移除原卷」删掉（题目还在）。合成文档恒为真（它没有原卷，这一位兼作写锁）。
    source_removed: bool
    has_answer: bool
    #: ``generated`` = 变式采用时合成的文档（与 ``BankQuestionDocumentOut.origin`` 同一判定）。
    origin: Literal["original", "generated"]
    #: 只有 ``generated`` 才有：父题的出处；父题已被删除时为 ``null``。
    generated_from: QuestionGeneratedFromOut | None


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
    session: AsyncSession, question_ids: Sequence[UUID], *, tenant_id: UUID, include_platform: bool = False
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

    ``include_platform``（docs/plan/14 A5）：题卡里可能有平台公共题（或已进卷的平台题，R5），它们的标签在平台
    租户里——放宽到 ``{本租户, 平台}``，第三个租户仍然挡住。
    """
    if not question_ids:
        return {}
    tenants = readable_tenant_ids(tenant_id) if include_platform else (tenant_id,)
    stmt = (
        select(QuestionTag.question_id, Tag.id, Tag.name, QuestionTag.source)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(
            QuestionTag.tenant_id.in_(tenants),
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
        origin=row.origin,
        generated_from=(
            QuestionGeneratedFromOut(
                document_name=row.generated_from.document_name,
                section_label=row.generated_from.section_label,
                number=row.generated_from.number,
            )
            if row.generated_from is not None
            else None
        ),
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
    # 题目所属租户（平台公共题可被别校老师读，A5b）；其余情况恒等于 ``ctx.tenant_id``。
    tenant_id = question.tenant_id
    tags = (await load_question_tags(session, [question.id], tenant_id=tenant_id)).get(question.id, [])
    provenance = await load_provenance(session, tenant_id=tenant_id, questions=[question])
    return _question_out(question, tags, provenance.get(question.id))
