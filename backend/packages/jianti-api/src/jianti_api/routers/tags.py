"""``/tags`` 与 ``PUT /questions/{id}/tags``：让"标签目录里的名字"能挂到题目上。

## 为什么需要这两个端点（T14 调研发现的阶段级缺口）

契约里此前**没有任何标签端点**：``tag_catalog`` 从未被播种，而 ``PATCH /questions/{id}``
的 ``tagIds`` **只接受本租户已存在的标签 UUID**（否则 404）。于是规格验收 28「标签只能从该
学段学科的目录中选」走不通——客户端能从 ``@jianti/domain`` 的 ``presetTags(subject, stage)``
算出候选名字，却没有任何入口把"本租户还没用过"的那个名字变成一道题上的标签。

本模块补上这条闭合路径：``GET /tags`` 让前端拿到本租户的标签词表，``PUT /questions/{id}/tags``
按**名** get-or-create 之后再整集替换该题的标签。

## 为什么单独一个模块（而不是塞进 questions.py）

两个端点同属"标签"这一个目的：一个读词表、一个写题目上的标签。``/tags`` 是租户级的词表
读取，本就不属于 ``/questions`` 前缀；而 ``questions.py`` 已经 1900+ 行，再挂两条带长注释
的端点只会让它更难读。这与 ``answer_imports.py`` 从 ``documents.py`` 独立出来是同一个先例
——**共用前缀、段数不同、路径不冲突**，注册进 ``ALL_ROUTERS`` 即可。

## 读路径复用

本模块不重写标签查询：读写回执都走 ``questions.load_question_tags``（T3 引入、T6 转公开的
那条 ``question_tags ⋈ tags`` 查询），与 ``GET /questions`` / ``GET /questions/{id}`` /
``GET /documents/{id}/review`` 是**同一个形状**——"前端拿到写回执就能直接替换本地状态"的
前提正是回执与读路径同形、同序。

## 冻结不动

``PATCH /questions/{id}`` 的 ``tagIds``（按 id 的整集替换）保持原样，作为按 id 的调用路径；
本模块服务的是"按名"的 UI 路径。两者最终都落到同一张 ``question_tags``。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Annotated, Final
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import ConfigDict
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import TagSource
from jianti_adapters.db.models.bank import Question, QuestionTag, QuestionTagSuggestion, Tag
from jianti_adapters.db.repository import TenantRepository
from jianti_api.deps import get_session, require
from jianti_api.routers.questions import TagOut, load_question_tags
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotFoundError, ValidationError
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action

router = APIRouter(tags=["tags"])

#: 单个标签名的长度上限。标签是给人一眼扫过的短词，不是句子——50 与旧系统标签输入框、
#: ``tag_catalog.name`` 的量级一致。
_MAX_TAG_NAME_LENGTH: Final[int] = 50

#: 一次请求最多提交多少个标签名（**去重后**计数，见 ``_normalize_tag_names``）。超过是
#: 422、**不截断**（同 ``listQuestions`` 对越界 ``pageSize``、``PUT /questions/{id}/regions``
#: 对超量 region 的取舍）。
_MAX_TAG_NAMES: Final[int] = 20

#: ``_replace_question_tags`` 最多重做几轮。预检失手（并发）导致 ``IntegrityError`` 时，那轮
#: 的 SAVEPOINT 回滚会把这一轮的 INSERT 与 DELETE **一起**撤掉；回查若发现目标状态没达成，就
#: 带着真实状态重做一轮。真实的并发窗口只有一个请求那么宽，重做一轮即可达成；给 3 轮留余量、
#: 避免持续被抢占时死循环（到顶仍在冲突就原样抛出，不冒认成功）。
_MAX_REPLACE_ATTEMPTS: Final[int] = 3


class _QuestionRepository(TenantRepository[Question]):
    """题目的租户作用域读取——与 ``questions.py`` 里同名子类的形状一致。

    各模块自带一个两行的子类，而不是 import 另一个模块的下划线私有名（``documents.py``
    只 import ``questions.py`` 的公开名，这条边界保持不变）。
    """

    model = Question


class QuestionTagsUpdateRequest(CamelModel):
    """``PUT /questions/{id}/tags`` 的请求体。``names`` 必填，**空数组合法**（= 清空本题的标签）。

    名字的语义校验（strip/非空/长度/数量）在 ``_normalize_tag_names`` 里做，返回类型化的
    422（``validation_failed``）——不用 Pydantic 约束，是因为那几条规则要按
    "strip → 去重 → 计数"的固定顺序执行，拆到模型层与端点两处会漂移。
    """

    model_config = ConfigDict(extra="forbid")
    names: list[str]


def _normalize_tag_names(names: Sequence[str]) -> list[str]:
    """``strip`` → 非空/长度校验 → 保序去重 → 数量上限；任何一项不合法都抛类型化 422。

    顺序刻意如此：**去重发生在数量上限之前**——``names`` 里重复的名字不该把客户端判成超限，
    "数量上限"约束的是这道题最终会挂上的标签个数（与"重复名只挂一次"``PUT []`` 清空是同一条
    语义）。逐项 ``strip()`` 在校验之前，所以 ``" 标签A "`` 与 ``"标签A"`` 是同一个名字
    （去重据此生效），strip 后为空即 422。
    """
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in names:
        name = raw.strip()
        if not name:
            raise ValidationError("标签名不能为空或纯空白")
        if len(name) > _MAX_TAG_NAME_LENGTH:
            raise ValidationError(f"单个标签名不能超过 {_MAX_TAG_NAME_LENGTH} 个字符", name=name)
        if name in seen:
            continue
        seen.add(name)
        normalized.append(name)
    if len(normalized) > _MAX_TAG_NAMES:
        raise ValidationError(f"一次最多提交 {_MAX_TAG_NAMES} 个标签", count=len(normalized))
    return normalized


async def _load_existing_tags(
    session: AsyncSession, *, tenant_id: UUID, names: Sequence[str]
) -> dict[str, Tag]:
    """把 ``names`` 里本租户**已有**的标签一次取回（``name -> Tag``）。

    一条 ``IN`` 查询取回整批，而不是逐名查询——一次 PUT 最多 20 个名字，逐个查会变成 20 条
    SQL。抽成具名函数还有一个作用：并发测试要把它换成"撒谎的预检"来强制走到
    ``_insert_tag`` 的 ``IntegrityError`` 分支（同 ``question_number_taken`` 的用法）。
    """
    if not names:
        return {}
    rows = (
        (await session.execute(select(Tag).where(Tag.tenant_id == tenant_id, Tag.name.in_(list(names)))))
        .scalars()
        .all()
    )
    return {tag.name: tag for tag in rows}


async def _insert_tag(session: AsyncSession, *, tenant_id: UUID, name: str) -> Tag:
    """插入一个租户级标签；并发撞 ``UniqueConstraint(tenant_id, name)`` 时回查取既有行。

    SAVEPOINT 在 ``add`` **之前**开好：``begin_nested()`` 会先把当前 pending 状态 flush
    一次，若等到 add 之后再开，那次隐式 flush 就落在 try 之外，``IntegrityError`` 会冒成
    500（同 ``patch_question``/``create_question_asset`` 的说明）。

    回查为空说明撞的不是这条唯一约束——原样抛出，不冒认。
    """
    nested = await session.begin_nested()
    tag = Tag(tenant_id=tenant_id, name=name)
    session.add(tag)
    try:
        await session.flush()
    except IntegrityError:
        await nested.rollback()
        existing = (
            await session.execute(select(Tag).where(Tag.tenant_id == tenant_id, Tag.name == name))
        ).scalar_one_or_none()
        if existing is None:
            raise
        return existing
    await nested.commit()
    return tag


async def _get_or_create_tags(session: AsyncSession, *, tenant_id: UUID, names: Sequence[str]) -> list[Tag]:
    """按 ``(tenant_id, name)`` get-or-create，返回 ``names`` 顺序的 ``Tag`` 行。

    只对 ``_load_existing_tags`` 没找到的名字插入；插入走 ``_insert_tag`` 的 SAVEPOINT 路径，
    并发同时决定插入同一个新名时由 ``UniqueConstraint(tenant_id, name)`` 兜住，抢输的一方
    回查拿到赢家写的那一行——两个请求都成功，``tags`` 只多一行。
    """
    existing = await _load_existing_tags(session, tenant_id=tenant_id, names=names)
    resolved: list[Tag] = []
    for name in names:
        tag = existing.get(name)
        if tag is None:
            tag = await _insert_tag(session, tenant_id=tenant_id, name=name)
            existing[name] = tag
        resolved.append(tag)
    return resolved


async def _load_question_tag_links(
    session: AsyncSession, *, tenant_id: UUID, question_id: UUID
) -> list[QuestionTag]:
    """本题当前的 ``question_tags`` 行。只读配对，不 join ``tags``——替换只关心
    ``(question_id, tag_id)`` 这一对在不在，标签名是展示层的事（读名字走 ``load_question_tags``）。

    ``tenant_id`` 谓词是**深度防御**（同 ``load_question_tags`` 的说明）：``question_tags``
    自己带 ``tenant_id``，调用方也已经按租户取过题目；加上它让这条查询**在自己的条件上**就是
    租户作用域的，未来的调用方把未过滤的 id 传进来也读不到别的租户的配对。
    """
    return list(
        (
            await session.execute(
                select(QuestionTag).where(
                    QuestionTag.tenant_id == tenant_id,
                    QuestionTag.question_id == question_id,
                )
            )
        )
        .scalars()
        .all()
    )


async def _replace_question_tags(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    question_id: UUID,
    tag_ids: Sequence[UUID],
) -> None:
    """整集替换该题的 ``question_tags`` 行——**不删 ``tags`` 表里的任何一行**。

    标签是**租户级词表**，不是题目的附属物：一道题不再引用某个标签，只是这一对配对消失，
    那个标签仍要在 ``GET /tags`` 里可见、仍能被别的题挂上。删 ``tags`` 行会静默破坏其它仍
    引用它的题目（``question_tags.tag_id`` 是 ON DELETE CASCADE，配对会跟着一起消失）。

    替换在一轮里做完：先补上缺的配对，再摘掉不在最终集合里的配对；整轮包在一个 SAVEPOINT 里。
    ``tag_ids`` 由 ``_get_or_create_tags`` 按名去重，所以正常情况下这里的 INSERT 不会撞
    ``question_tags`` 的复合主键 ``(question_id, tag_id)``；只有并发下另一个请求刚插了同一对
    时才可能撞。撞了之后**不能只看"要的都在"就收工**：SAVEPOINT 回滚把这一轮的 DELETE 也一起
    撤了，所以要的都在、不要的却还在，是没达成目标状态——必须当前集合**逐项等于** ``wanted``
    才算数（``wanted == settled``），否则重做一轮（见 ``_MAX_REPLACE_ATTEMPTS``）。只看
    ``wanted <= settled`` 会让"请求删标签"在并发下 200 返回、标签却仍挂着。
    """
    wanted = set(tag_ids)
    for attempt in range(_MAX_REPLACE_ATTEMPTS):
        existing_links = await _load_question_tag_links(
            session, tenant_id=tenant_id, question_id=question_id
        )
        existing_by_tag_id = {link.tag_id: link for link in existing_links}

        nested = await session.begin_nested()
        try:
            for tag_id in tag_ids:
                if tag_id not in existing_by_tag_id:
                    session.add(QuestionTag(tenant_id=tenant_id, question_id=question_id, tag_id=tag_id))
            for tag_id, link in existing_by_tag_id.items():
                if tag_id not in wanted:
                    await session.delete(link)
            await session.flush()
        except IntegrityError:
            await nested.rollback()
            # 并发窗口：另一个请求刚为同一道题插了同一对 (question_id, tag_id)（复合主键）。
            # 回滚把 SAVEPOINT 关掉的同时，也把这一轮的 DELETE 一起撤了——所以**完整**达成目标
            # 状态（``wanted == settled``，``settled`` 是回滚后重查到的当前状态）才算幂等成功；
            # 只检查 ``wanted <= settled`` 会漏掉"该删没删"的半成品，见函数 docstring。回滚已经把
            # SAVEPOINT 关掉，所以达成时 **return** 而不走到函数末尾的 commit（否则
            # ResourceClosedError，同 documents.py 与 _replace_vision_variant 的说明）。
            settled = {
                link.tag_id
                for link in await _load_question_tag_links(
                    session, tenant_id=tenant_id, question_id=question_id
                )
            }
            if wanted == settled:
                return
            if attempt == _MAX_REPLACE_ATTEMPTS - 1:
                # 重做到上限仍没达成（持续被并发抢占）——原样抛出，不冒认成功。
                raise
            # 带着真实状态重做一轮：下一轮读到的就是并发方已提交的配对，只会补真正缺的、删多余的。
            continue
        await nested.commit()
        return


@router.get(
    "/tags",
    response_model=list[TagOut],
    operation_id="listTags",
    summary="列出本租户的标签词表（按名称排序）",
)
async def list_tags(
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_SEARCH_OWN))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[TagOut]:
    """本租户的标签（可能为空）——``tags`` 表只在本租户真的用过某个名字时才有一行。

    不分页：标签是租户级短词表，量级是个位数到几十，分页只会让前端多拼一次。排序
    ``name, id`` 与 ``load_question_tags`` 逐字一致——两处读同一张表却给出不同的顺序，正是
    "下拉框里的顺序和题目上的标签顺序对不上"这类问题的来源。
    """
    rows = (
        (await session.execute(select(Tag).where(Tag.tenant_id == ctx.tenant_id).order_by(Tag.name, Tag.id)))
        .scalars()
        .all()
    )
    return [TagOut.model_validate(row) for row in rows]


@router.put(
    "/questions/{question_id}/tags",
    response_model=list[TagOut],
    operation_id="setQuestionTags",
    summary="按名整集替换题目标签（get-or-create）",
)
async def set_question_tags(
    question_id: UUID,
    payload: QuestionTagsUpdateRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[TagOut]:
    """把题目上的标签**整集替换**成 ``names`` 对应的标签（按名 get-or-create）。

    这是规格验收 28「标签只能从该学段学科的目录中选」的落地点：客户端从
    ``presetTags(subject, stage)`` 拿到目录里的名字，直接按名提交；本端点负责把这些名字变成
    本租户的 ``tags`` 行并挂到题上，**不需要客户端先创建标签、也拿不到标签 id**。

    语义与顺序：

    1. **题目必须属于本租户 → 404**（跨租户与不存在同响应），在任何写入之前。
    2. **名字规范化 → 422**：``strip`` 后非空、去重（保首现顺序）、单项 ≤50、去重后 ≤20。
       不合法时一个 ``tags`` 行都不创建。
    3. **get-or-create**：``(tenant_id, name)`` 已存在就复用，否则插入。并发同时插入同一个
       新名由 ``UniqueConstraint(tenant_id, name)`` 兜住，抢输的一方回查复用赢家的行，两个
       请求都成功（见 ``_insert_tag``）。
    4. **整集替换**该题的 ``question_tags``：补缺、摘多；空数组 = 清空。**绝不删 ``tags``
       表里不再被任何题引用的行**——标签是租户级词表（见 ``_replace_question_tags``）。
    5. **回执用 ``load_question_tags`` 重读一次**，返回落定后的 ``list[TagOut]``（按 name 排序，
       与读路径同形同序），前端可直接替换本地状态。

    **幂等**：同一个 ``names`` 重复提交不新增 ``tags`` 行、不改变 ``question_tags`` 结果。

    **没有 approved 保护**：本题是 `approved` 也不拒绝——标签是审核工作台的正常编辑面
    （教师一边审一边归类），与 `answer` 那种"已定稿就不能改"的字段不是一回事。**不要**把
    答案的保护逻辑照搬到这里；如果将来产品要求冻结已审题目的标签，那是一条独立的决策，
    不该由本端点的实现顺带做出。

    顺序：题目 404 → 名字规范化（纯计算）→ get-or-create → 替换 → 重读回执。失败全部是既有
    的类型化错误（404/422），除成功路径外不写任何行。
    """
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()

    names = _normalize_tag_names(payload.names)
    tags = await _get_or_create_tags(session, tenant_id=ctx.tenant_id, names=names)
    # 先取出 id 再交给替换逻辑：替换内部的 SAVEPOINT 一旦回滚会 expire 掉这些 Tag 对象，
    # 回滚之后再去读 ``tag.id`` 会触发 async session 里的一次隐式刷新（MissingGreenlet，
    # 一个 500）——同 ``_apply_question_update`` 里对 ``question.document_id`` 的处置。
    tag_ids = [tag.id for tag in tags]
    await _replace_question_tags(session, tenant_id=ctx.tenant_id, question_id=question_id, tag_ids=tag_ids)
    settled = await load_question_tags(session, [question_id], tenant_id=ctx.tenant_id)
    return settled.get(question_id, [])


# ── 10d §四：「AI 建议」标签的采纳与忽略 ────────────────────────────────


async def _get_suggestion_or_404(
    session: AsyncSession, ctx: TenantContext, *, question_id: UUID, suggestion_id: UUID
) -> QuestionTagSuggestion:
    """建议必须同时属于这道题与当前租户，否则 404（跨租户与不存在同响应）。"""
    question = await _QuestionRepository(session, ctx.tenant_id).get(question_id)
    if question is None:
        raise NotFoundError()
    suggestion = (
        await session.execute(
            select(QuestionTagSuggestion).where(
                QuestionTagSuggestion.id == suggestion_id,
                QuestionTagSuggestion.question_id == question_id,
                QuestionTagSuggestion.tenant_id == ctx.tenant_id,
            )
        )
    ).scalar_one_or_none()
    if suggestion is None:
        raise NotFoundError()
    return suggestion


@router.post(
    "/questions/{question_id}/tag-suggestions/{suggestion_id}/accept",
    response_model=list[TagOut],
    operation_id="acceptQuestionTagSuggestion",
    summary="采纳一条「AI 建议」标签（挂到题上、来源记为 manual，并删掉这条建议）",
)
async def accept_question_tag_suggestion(
    question_id: UUID,
    suggestion_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[TagOut]:
    """教师点了采纳，这就是教师的决定——来源记 ``manual``，不是 ``ai``。

    按名 get-or-create 与 ``PUT /questions/{id}/tags`` 同一路径；题上已经挂着同名标签时幂等
    （只删建议）。回执同 ``PUT`` 端点：落定后的整题标签，前端可直接替换本地状态。
    """
    suggestion = await _get_suggestion_or_404(
        session, ctx, question_id=question_id, suggestion_id=suggestion_id
    )
    name = suggestion.name
    (tag,) = await _get_or_create_tags(session, tenant_id=ctx.tenant_id, names=[name])
    tag_id = tag.id
    links = await _load_question_tag_links(session, tenant_id=ctx.tenant_id, question_id=question_id)
    linked = {link.tag_id for link in links}
    if tag_id not in linked:
        session.add(
            QuestionTag(
                tenant_id=ctx.tenant_id, question_id=question_id, tag_id=tag_id, source=TagSource.MANUAL
            )
        )
    await session.execute(delete(QuestionTagSuggestion).where(QuestionTagSuggestion.id == suggestion_id))
    await session.flush()
    settled = await load_question_tags(session, [question_id], tenant_id=ctx.tenant_id)
    return settled.get(question_id, [])


@router.delete(
    "/questions/{question_id}/tag-suggestions/{suggestion_id}",
    status_code=204,
    operation_id="dismissQuestionTagSuggestion",
    summary="忽略一条「AI 建议」标签（删掉这条建议，不影响题上已有的标签）",
)
async def dismiss_question_tag_suggestion(
    question_id: UUID,
    suggestion_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    await _get_suggestion_or_404(session, ctx, question_id=question_id, suggestion_id=suggestion_id)
    await session.execute(delete(QuestionTagSuggestion).where(QuestionTagSuggestion.id == suggestion_id))
    await session.flush()
