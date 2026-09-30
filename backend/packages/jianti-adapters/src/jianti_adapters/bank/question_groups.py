"""同一道题合并显示（``docs/rebuild/10f`` §四，决策 42）的数据库读写。

规则（指纹、主版本、加入与离开）在 ``jianti_domains.bank.question_groups``，这里只做取数与落库：

- **进入题库**（``enter_bank_for_document`` / ``enter_bank_for_question``）：文档「完成审核并入库」时它的
  已通过题，
  以及文档已入库后才单独通过的题。存下指纹，能合并就合并；
- **离开**（``leave_group``）：拆开、题目改回待复核、所在文档被删（删之前，``leave_groups_for_document``）；
- 审核视图的「入库后合并」提示（``find_merge_targets``）与题目接口的来源（``load_provenance``）；
- 三个公开的 SQL 谓词（docs/rebuild/11 Task 7，R18）：``card_condition``（卡片 = 不在组里的题 + 各组主版本）、
  ``in_group_with_document``（「来源」筛选按组成员命中）、``in_bank_condition``（题库里的题）——``listQuestions``、
  题库检索与文件夹计数共用这一份，不再各写一遍；
- ``main_question_id_for``（docs/rebuild/11 Task 9，R20）：变式生成把组内非主版本的 id 换成主版本。

**变式题永不合并**（docs/rebuild/11 R21）：变式题（``is_variation_question`` 的四个来历字段任一非空）与
变式采用时合成的文档（``mime_type = GENERATED_DOCUMENT_MIME``）里的题不存指纹、不进组——它们是新题，不该与
任何原卷题合并，也不能被后来入库的题挑去当伙伴或主版本。守卫在 ``enter_bank``（两条入口「完成审核并入库」/
``backfill-merge`` 与单题改回 ``approved`` 都经过它），``document_fingerprints`` 也不给它们算指纹（不参与
「同文档撞指纹」的判定），合成文档整份跳过。

**题库里的题**＝``status = approved`` 且所属文档 ``status = complete``；**所有者**＝文档上传者
``documents.created_by``
（为空不合并）。调用方负责先按租户取好题目与文档；这里每条查询仍带 ``tenant_id`` 谓词（深度防御）。

建组是「先查再插」：同一位老师并发入库两份含同一道题的文档时，两个请求可能都去建同一个组，后提交的撞
``(tenant_id, owner_id, fingerprint)`` 唯一约束、整个请求失败——重试即会走「加入已有的组」。这个窗口极窄，
不值得为它在这里开 SAVEPOINT（回滚 SAVEPOINT 会把本请求里已加载的题目全部 expire，后面读属性就是
``MissingGreenlet``）。
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from typing import Literal
from uuid import UUID

from sqlalchemy import ColumnElement, and_, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.orm.util import AliasedClass

from jianti_adapters.db.enums import AssetRole, DocumentStatus, QuestionStatus, TagSource
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionMergeGroup,
    QuestionTag,
)
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_core.errors import ConflictError
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.bank.provenance import is_variation_question
from jianti_domains.bank.public_bank import PUBLIC_BANK_DOCUMENT_MIME
from jianti_domains.bank.question_groups import (
    MemberFacts,
    ambiguous_fingerprints,
    answers_disagree,
    choose_main,
    has_answer,
    main_rank_key,
    plan_leave,
    question_fingerprint,
    should_switch_main_on_join,
)
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME

#: 永不进合并组的合成文档：变式采用（R21）与平台公共题库（docs/plan/14 D1）。
_SYNTHETIC_MIMES = frozenset({GENERATED_DOCUMENT_MIME, PUBLIC_BANK_DOCUMENT_MIME})


class LeaveReason(StrEnum):
    OPT_OUT = "opt_out"
    UNAPPROVED = "unapproved"
    DOCUMENT_DELETED = "document_deleted"


# ── 卡片谓词（docs/rebuild/11 Task 7，R18）─────────────────────────────────────

#: 谓词作用在哪个 ``questions`` 实体上：表本身，或调用方的 ``aliased(Question)``。
QuestionEntity = type[Question] | AliasedClass[Question]
DocumentEntity = type[Document] | AliasedClass[Document]


def card_condition(question: QuestionEntity = Question) -> ColumnElement[bool]:
    """卡片：不在合并组里的题，或它所在组的主版本（10f §4.3——同一道题在题库里只出现一次）。"""
    return or_(
        question.merge_group_id.is_(None),
        exists(
            select(QuestionMergeGroup.id).where(
                QuestionMergeGroup.id == question.merge_group_id,
                QuestionMergeGroup.main_question_id == question.id,
            )
        ),
    )


def in_group_with_document(document_id: UUID, question: QuestionEntity = Question) -> ColumnElement[bool]:
    """「来源」筛选（10f §4.5）：题目自己属于这份文档，或它所在的合并组里有这份文档的题。"""
    member = aliased(Question)
    return or_(
        question.document_id == document_id,
        and_(
            question.merge_group_id.is_not(None),
            exists(
                select(member.id).where(
                    member.merge_group_id == question.merge_group_id,
                    member.document_id == document_id,
                )
            ),
        ),
    )


def in_bank_condition(
    question: QuestionEntity = Question, document: DocumentEntity = Document
) -> ColumnElement[bool]:
    """题库里的题（10f §4.3，R25）：``status = approved`` 且所属文档 ``status = complete``。

    调用方负责把 ``document`` join 到 ``question.document_id`` 上——这里只给条件，不替调用方决定 FROM。
    """
    return and_(question.status == QuestionStatus.APPROVED, document.status == DocumentStatus.COMPLETE)


async def main_question_id_for(session: AsyncSession, *, tenant_id: UUID, question_id: UUID) -> UUID | None:
    """这道题所在卡片的主版本 id（docs/rebuild/11 Task 9，R20：变式从主版本生成）。

    题不存在（或不属于本租户）→ ``None``；不在组里 → 它自己；在组里 → 组的 ``main_question_id``。一条查询。
    """
    row = (
        await session.execute(
            select(Question.id, QuestionMergeGroup.main_question_id)
            .outerjoin(
                QuestionMergeGroup,
                and_(
                    QuestionMergeGroup.id == Question.merge_group_id,
                    QuestionMergeGroup.tenant_id == Question.tenant_id,
                ),
            )
            # 平台公共题（A5b）也可以做变式来源；可见性由调用方随后的 ``load_variation_source`` 把关。
            .where(Question.tenant_id.in_({tenant_id, PLATFORM_TENANT_ID}), Question.id == question_id)
        )
    ).one_or_none()
    if row is None:
        return None
    own_id: UUID = row[0]
    main_id: UUID | None = row[1]
    return main_id if main_id is not None else own_id


def _is_variation(question: Question) -> bool:
    return is_variation_question(
        parent_question_id=question.parent_question_id,
        parent_external_id=question.parent_external_id,
        variation_kind=question.variation_kind,
        variation_review=question.variation_review,
    )


async def _never_merges(session: AsyncSession, question: Question) -> bool:
    """R21：变式题、合成文档里的题永不合并。

    文档用 ``session.get``：两个调用方都已经取过它，命中 identity map，不多发查询。
    """
    if _is_variation(question):
        return True
    document = await session.get(Document, question.document_id)
    return document is not None and document.mime_type in _SYNTHETIC_MIMES


def _facts(question: Question) -> MemberFacts:
    return MemberFacts(
        question_id=question.id,
        document_id=question.document_id,
        has_answer=has_answer(answer_status=question.answer_status, answer=question.answer),
        has_analysis=bool(question.analysis.strip()),
        created_at=question.created_at,
    )


async def document_fingerprints(
    session: AsyncSession, *, tenant_id: UUID, document_id: UUID
) -> dict[UUID, str | None]:
    """按**当前内容**算本文档每道题的指纹；本文档里撞指纹的几道记为 ``None``（都不参与合并）。三条查询。

    变式题不在结果里（R21）：它们不存指纹，也不该让同文档里内容相同的普通题被判成「撞指纹」。
    """
    rows = (
        await session.execute(
            select(
                Question.id,
                Question.type,
                Question.stem,
                Question.options,
                Question.material_id,
                Question.parent_question_id,
                Question.parent_external_id,
                Question.variation_kind,
                Question.variation_review,
            ).where(Question.tenant_id == tenant_id, Question.document_id == document_id)
        )
    ).all()
    materials: dict[UUID, str] = {
        material_id: content
        for material_id, content in (
            await session.execute(
                select(QuestionMaterial.id, QuestionMaterial.content).where(
                    QuestionMaterial.tenant_id == tenant_id, QuestionMaterial.document_id == document_id
                )
            )
        ).all()
    }
    image_counts: dict[UUID, int] = {
        question_id: int(count)
        for question_id, count in (
            await session.execute(
                select(QuestionAsset.question_id, func.count())
                .join(Question, Question.id == QuestionAsset.question_id)
                .where(
                    Question.tenant_id == tenant_id,
                    Question.document_id == document_id,
                    QuestionAsset.role.in_((AssetRole.QUESTION, AssetRole.OPTION)),
                )
                .group_by(QuestionAsset.question_id)
            )
        ).all()
    }
    raw: dict[UUID, str | None] = {}
    for question_id, question_type, stem, options, material_id, *provenance in rows:
        parent_question_id, parent_external_id, variation_kind, variation_review = provenance
        if is_variation_question(
            parent_question_id=parent_question_id,
            parent_external_id=parent_external_id,
            variation_kind=variation_kind,
            variation_review=variation_review,
        ):
            continue
        raw[question_id] = question_fingerprint(
            type=str(question_type),
            stem=stem,
            options=[option for option in options or () if isinstance(option, Mapping)],
            material_content=materials.get(material_id) if material_id is not None else None,
            image_count=image_counts.get(question_id, 0),
        )
    ambiguous = ambiguous_fingerprints(raw.values())
    return {question_id: None if fp in ambiguous else fp for question_id, fp in raw.items()}


async def _group_members(session: AsyncSession, group: QuestionMergeGroup) -> list[Question]:
    return list(
        (
            await session.execute(
                select(Question)
                .where(Question.tenant_id == group.tenant_id, Question.merge_group_id == group.id)
                .order_by(Question.created_at, Question.id)
            )
        )
        .scalars()
        .all()
    )


async def _carry_organization(session: AsyncSession, *, old: Question, new: Question) -> None:
    """主版本变更时，原主版本的文件夹（新主版本没有时）与教师挂的标签（并集）转到新主版本。"""
    if new.folder_id is None:
        new.folder_id = old.folder_id
    manual_tag_ids = set(
        (
            await session.execute(
                select(QuestionTag.tag_id).where(
                    QuestionTag.question_id == old.id, QuestionTag.source == TagSource.MANUAL
                )
            )
        ).scalars()
    )
    present = set(
        (await session.execute(select(QuestionTag.tag_id).where(QuestionTag.question_id == new.id))).scalars()
    )
    for tag_id in sorted(manual_tag_ids - present, key=str):
        session.add(
            QuestionTag(tenant_id=new.tenant_id, question_id=new.id, tag_id=tag_id, source=TagSource.MANUAL)
        )


def _carry_content(*, old: Question, new: Question) -> None:
    """主版本所在文档被删时：老师在题库里看到（可能改过）的内容抄给接任的那道。"""
    new.stem = old.stem
    new.options = old.options
    new.answer = old.answer
    new.analysis = old.analysis
    new.score = old.score
    new.answer_status = old.answer_status


async def _switch_main(
    session: AsyncSession, group: QuestionMergeGroup, *, old: Question, new: Question, carry_content: bool
) -> None:
    group.main_question_id = new.id
    if carry_content:
        _carry_content(old=old, new=new)
    await _carry_organization(session, old=old, new=new)


async def _find_partner(
    session: AsyncSession, *, tenant_id: UUID, owner_id: UUID, fingerprint: str, question: Question
) -> Question | None:
    """同指纹、同所有者、在题库里、不在本文档、不在组里、没拆开过的单题；所在文档里撞指纹的不要。"""
    rows = list(
        (
            await session.execute(
                select(Question)
                .join(Document, Document.id == Question.document_id)
                .where(
                    Question.tenant_id == tenant_id,
                    Question.fingerprint == fingerprint,
                    Question.merge_group_id.is_(None),
                    Question.merge_opt_out.is_(False),
                    Question.status == QuestionStatus.APPROVED,
                    Question.document_id != question.document_id,
                    Question.id != question.id,
                    Document.status == DocumentStatus.COMPLETE,
                    Document.created_by == owner_id,
                )
            )
        )
        .scalars()
        .all()
    )
    per_document = Counter(row.document_id for row in rows)
    eligible = [row for row in rows if per_document[row.document_id] == 1]
    if not eligible:
        return None
    return min(eligible, key=lambda row: main_rank_key(_facts(row)))


EnterOutcome = Literal["already", "single", "joined", "switched", "created"]


async def enter_bank(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    question: Question,
    fingerprint: str | None,
    owner_id: UUID | None,
) -> EnterOutcome:
    """一道刚进入题库的题：存下指纹，能合并就合并（§4.3）。

    ``fingerprint`` 由 ``document_fingerprints`` 给出。变式题 / 合成文档里的题（R21）原样返回 ``single``：
    指纹与 ``merge_group_id`` 都不碰。
    """
    if await _never_merges(session, question):
        return "single"
    if question.merge_group_id is not None:
        return "already"
    question.fingerprint = fingerprint
    if fingerprint is None or question.merge_opt_out or owner_id is None:
        return "single"

    group = (
        await session.execute(
            select(QuestionMergeGroup).where(
                QuestionMergeGroup.tenant_id == tenant_id,
                QuestionMergeGroup.owner_id == owner_id,
                QuestionMergeGroup.fingerprint == fingerprint,
            )
        )
    ).scalar_one_or_none()
    if group is not None:
        members = await _group_members(session, group)
        if any(member.document_id == question.document_id for member in members):
            return "single"  # 同一份文档的题永不合并
        question.merge_group_id = group.id
        main = next((member for member in members if member.id == group.main_question_id), None)
        if main is not None and should_switch_main_on_join(
            main=_facts(main), newcomer=_facts(question), pinned=group.main_pinned
        ):
            await _switch_main(session, group, old=main, new=question, carry_content=False)
            await session.flush()
            return "switched"
        await session.flush()
        return "joined"

    partner = await _find_partner(
        session, tenant_id=tenant_id, owner_id=owner_id, fingerprint=fingerprint, question=question
    )
    if partner is None:
        return "single"
    main_id = choose_main([_facts(partner), _facts(question)]).question_id
    group = QuestionMergeGroup(
        tenant_id=tenant_id,
        owner_id=owner_id,
        fingerprint=fingerprint,
        main_question_id=main_id,
        main_pinned=False,
    )
    session.add(group)
    # 组行先落库，两道题的 ``merge_group_id`` 再指过去（两张表互相引用，不能指望一次 flush 排对顺序）。
    await session.flush()
    partner.merge_group_id = group.id
    question.merge_group_id = group.id
    if main_id == question.id:
        # 那道单题原本就是题库里的卡片，老师给它归的文件夹、挂的标签跟着转到新主版本。
        await _carry_organization(session, old=partner, new=question)
    await session.flush()
    return "created"


async def enter_bank_for_document(
    session: AsyncSession, *, tenant_id: UUID, document: Document
) -> Counter[EnterOutcome]:
    """「完成审核并入库」：本文档每道已通过的题依次进入题库。返回各结果的计数（补算命令打印用）。

    变式采用时合成的文档整份跳过（R21，``backfill-merge`` 会遍历到它）：一道题都不算、不计数。
    """
    if document.mime_type in _SYNTHETIC_MIMES:
        return Counter()
    fingerprints = await document_fingerprints(session, tenant_id=tenant_id, document_id=document.id)
    questions = (
        await session.execute(
            select(Question)
            .where(
                Question.tenant_id == tenant_id,
                Question.document_id == document.id,
                Question.status == QuestionStatus.APPROVED,
            )
            .order_by(Question.created_at, Question.id)
        )
    ).scalars()
    outcomes: Counter[EnterOutcome] = Counter()
    for question in list(questions):
        outcomes[
            await enter_bank(
                session,
                tenant_id=tenant_id,
                question=question,
                fingerprint=fingerprints.get(question.id),
                owner_id=document.created_by,
            )
        ] += 1
    return outcomes


async def enter_bank_for_question(session: AsyncSession, *, tenant_id: UUID, question: Question) -> None:
    """文档已入库后才单独通过的一道题（``PATCH`` / ``batch-update`` 把状态改成 ``approved``）。"""
    document = await session.get(Document, question.document_id)
    if (
        document is None
        or document.tenant_id != tenant_id
        or document.status is not DocumentStatus.COMPLETE
        or document.mime_type in _SYNTHETIC_MIMES
    ):
        return
    fingerprints = await document_fingerprints(session, tenant_id=tenant_id, document_id=document.id)
    await enter_bank(
        session,
        tenant_id=tenant_id,
        question=question,
        fingerprint=fingerprints.get(question.id),
        owner_id=document.created_by,
    )


async def leave_group(
    session: AsyncSession, *, tenant_id: UUID, question: Question, reason: LeaveReason
) -> None:
    """一道题离开它的组（§4.3）：是主版本就先换主版本（所在文档被删时连内容一起抄过去），不足两道就解散。"""
    if question.merge_group_id is None:
        return
    group = await session.get(QuestionMergeGroup, question.merge_group_id)
    if group is None or group.tenant_id != tenant_id:
        question.merge_group_id = None
        return
    members = await _group_members(session, group)
    remaining = [member for member in members if member.id != question.id]
    plan = plan_leave(
        remaining=[_facts(member) for member in remaining],
        leaving_is_main=group.main_question_id == question.id,
    )
    question.merge_group_id = None
    if plan.new_main is not None:
        new_main = next(member for member in remaining if member.id == plan.new_main.question_id)
        await _switch_main(
            session, group, old=question, new=new_main, carry_content=reason is LeaveReason.DOCUMENT_DELETED
        )
        group.main_pinned = False
    await session.flush()
    if plan.dissolve:
        for member in remaining:
            member.merge_group_id = None
        await session.flush()
        await session.delete(group)
        await session.flush()


async def leave_groups_for_document(session: AsyncSession, *, tenant_id: UUID, document_id: UUID) -> int:
    """``deleteDocument(with_questions)`` 删之前：本文档每道组内题离组（主版本换人并抄内容）。

    返回离组的题数。
    """
    questions = list(
        (
            await session.execute(
                select(Question).where(
                    Question.tenant_id == tenant_id,
                    Question.document_id == document_id,
                    Question.merge_group_id.is_not(None),
                )
            )
        )
        .scalars()
        .all()
    )
    for question in questions:
        await leave_group(
            session, tenant_id=tenant_id, question=question, reason=LeaveReason.DOCUMENT_DELETED
        )
    return len(questions)


async def opt_out(session: AsyncSession, *, tenant_id: UUID, question: Question) -> None:
    """「不是同一道题 / 拆开」：以后不再自动合并；在组里就离组。幂等。"""
    question.merge_opt_out = True
    await leave_group(session, tenant_id=tenant_id, question=question, reason=LeaveReason.OPT_OUT)
    await session.flush()


async def set_main(session: AsyncSession, *, tenant_id: UUID, question: Question) -> None:
    """「设为主版本」：换成这道题并固定下来（之后新来的一份即使有答案也不自动换）。不在组里 → 409。"""
    group = (
        await session.get(QuestionMergeGroup, question.merge_group_id)
        if question.merge_group_id is not None
        else None
    )
    if group is None or group.tenant_id != tenant_id:
        raise ConflictError("这道题没有和别的题合并，不能设为主版本")
    if group.main_question_id != question.id:
        old = await session.get(Question, group.main_question_id)
        if old is None:
            group.main_question_id = question.id
        else:
            await _switch_main(session, group, old=old, new=question, carry_content=False)
    group.main_pinned = True
    await session.flush()


# ── 审核视图：「入库后合并」────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class MergeTarget:
    #: 入库后会合并过去的那道题：组的主版本，或那道单题。
    question_id: UUID
    has_answer: bool
    #: 入库后卡片显示哪一份（按主版本规则推算）。
    display_after_merge: Literal["existing", "this"]


async def find_merge_targets(
    session: AsyncSession, *, tenant_id: UUID, document: Document, questions: Sequence[Question]
) -> dict[UUID, MergeTarget]:
    """还没进题库的题里，按**当前内容**能对上题库里组或单题的那些（§4.5 ``mergeTarget``）。"""
    owner_id = document.created_by
    if owner_id is None:
        return {}
    in_bank = document.status is DocumentStatus.COMPLETE
    candidates = [
        question
        for question in questions
        if question.merge_group_id is None
        and not question.merge_opt_out
        and not (in_bank and question.status is QuestionStatus.APPROVED)
    ]
    if not candidates:
        return {}
    fingerprints = await document_fingerprints(session, tenant_id=tenant_id, document_id=document.id)
    wanted = {fp for question in candidates if (fp := fingerprints.get(question.id)) is not None}
    if not wanted:
        return {}

    groups = {
        group.fingerprint: group
        for group in (
            await session.execute(
                select(QuestionMergeGroup).where(
                    QuestionMergeGroup.tenant_id == tenant_id,
                    QuestionMergeGroup.owner_id == owner_id,
                    QuestionMergeGroup.fingerprint.in_(wanted),
                )
            )
        ).scalars()
    }
    group_ids = [group.id for group in groups.values()]
    mains = {
        question.id: question
        for question in (
            await session.execute(
                select(Question).where(
                    Question.tenant_id == tenant_id,
                    Question.id.in_([group.main_question_id for group in groups.values()]),
                )
            )
        ).scalars()
    }
    groups_with_this_document = set(
        (
            await session.execute(
                select(Question.merge_group_id).where(
                    Question.tenant_id == tenant_id,
                    Question.merge_group_id.in_(group_ids),
                    Question.document_id == document.id,
                )
            )
        ).scalars()
    )
    singles = list(
        (
            await session.execute(
                select(Question)
                .join(Document, Document.id == Question.document_id)
                .where(
                    Question.tenant_id == tenant_id,
                    Question.fingerprint.in_(wanted),
                    Question.merge_group_id.is_(None),
                    Question.merge_opt_out.is_(False),
                    Question.status == QuestionStatus.APPROVED,
                    Question.document_id != document.id,
                    Document.status == DocumentStatus.COMPLETE,
                    Document.created_by == owner_id,
                )
            )
        )
        .scalars()
        .all()
    )
    per_document = Counter((single.document_id, single.fingerprint) for single in singles)
    singles_by_fp: dict[str, list[Question]] = {}
    for single in singles:
        if single.fingerprint is not None and per_document[(single.document_id, single.fingerprint)] == 1:
            singles_by_fp.setdefault(single.fingerprint, []).append(single)

    targets: dict[UUID, MergeTarget] = {}
    for question in candidates:
        fp = fingerprints.get(question.id)
        if fp is None:
            continue
        newcomer = _facts(question)
        group = groups.get(fp)
        if group is not None:
            main = mains.get(group.main_question_id)
            if group.id in groups_with_this_document or main is None:
                continue
            main_facts = _facts(main)
            switch = should_switch_main_on_join(main=main_facts, newcomer=newcomer, pinned=group.main_pinned)
            targets[question.id] = MergeTarget(
                question_id=main.id,
                has_answer=main_facts.has_answer,
                display_after_merge="this" if switch else "existing",
            )
            continue
        partners = singles_by_fp.get(fp)
        if not partners:
            continue
        partner = min(partners, key=lambda row: main_rank_key(_facts(row)))
        partner_facts = _facts(partner)
        main_id = choose_main([partner_facts, newcomer]).question_id
        targets[question.id] = MergeTarget(
            question_id=partner.id,
            has_answer=partner_facts.has_answer,
            display_after_merge="this" if main_id == question.id else "existing",
        )
    return targets


# ── 题目接口：来源 ──────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class GeneratedFrom:
    """变式题是从哪道题生成的：父题（``parent_question_id``）**现在**所在的文档、节与题号。"""

    document_name: str
    section_label: str
    number: str


@dataclass(frozen=True, slots=True)
class SourceRow:
    question_id: UUID
    document_id: UUID
    document_name: str
    section_label: str
    number: str
    uploaded_at: datetime
    #: 合成文档恒为真——它没有原卷，``source_removed_at`` 在这里兼作写锁（变式采用时写入）。
    source_removed: bool
    has_answer: bool
    answer: str
    #: ``generated`` = 变式采用时合成的文档（``mime_type = application/x-jianti-generated``）。
    origin: Literal["original", "generated"]
    #: 只有 ``generated`` 才可能有；父题已被删除（``parent_question_id`` 置空）时为 ``None``。
    generated_from: GeneratedFrom | None


@dataclass(frozen=True, slots=True)
class Provenance:
    #: 不在组里：只有自己；在组里：全组，主版本在前，其余按上传时间正序。
    sources: tuple[SourceRow, ...]
    group_id: UUID | None = None
    main_question_id: UUID | None = None
    pinned: bool = False
    answers_disagree: bool = False


def _tenants(tenant_id: UUID, include_platform: bool) -> tuple[UUID, ...]:
    """来源 / 合并信息的租户谓词：默认本租户；``include_platform`` 时再加平台租户（docs/plan/14 A5：题卡里的
    平台
    公共题）。与 ``jianti_adapters.bank.visibility.readable_tenant_ids`` 同一口径（那个模块 import 本模块，
    这里不能反向
    import）。"""
    if include_platform and tenant_id != PLATFORM_TENANT_ID:
        return (tenant_id, PLATFORM_TENANT_ID)
    return (tenant_id,)


async def load_source_rows(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID], include_platform: bool = False
) -> dict[UUID, SourceRow]:
    """一次 join 取这批题各自的来源（文档名、节、题号、上传时间）；其中有合成文档里的变式题时，再一次 join
    取它们父题的出处（``generated_from``）——没有变式题就只有第一条查询。"""
    if not question_ids:
        return {}
    rows = (
        await session.execute(
            select(
                Question.id,
                Question.document_id,
                Question.number,
                Question.answer,
                Question.answer_status,
                Question.parent_question_id,
                Document.name,
                Document.created_at,
                Document.source_removed_at,
                Document.mime_type,
                DocumentSection.label,
            )
            .join(Document, Document.id == Question.document_id)
            .join(DocumentSection, DocumentSection.id == Question.section_id)
            .where(
                Question.tenant_id.in_(_tenants(tenant_id, include_platform)),
                Question.id.in_(list(dict.fromkeys(question_ids))),
            )
        )
    ).all()
    parent_ids = [
        row.parent_question_id
        for row in rows
        if row.mime_type == GENERATED_DOCUMENT_MIME and row.parent_question_id is not None
    ]
    parents = await _load_generated_from(
        session, tenant_id=tenant_id, question_ids=parent_ids, include_platform=include_platform
    )
    result: dict[UUID, SourceRow] = {}
    for (
        question_id,
        document_id,
        number,
        answer,
        answer_status,
        parent_id,
        name,
        created_at,
        removed_at,
        mime_type,
        label,
    ) in rows:
        generated = mime_type == GENERATED_DOCUMENT_MIME
        result[question_id] = SourceRow(
            question_id=question_id,
            document_id=document_id,
            document_name=name,
            section_label=label,
            number=number,
            uploaded_at=created_at,
            source_removed=removed_at is not None,
            has_answer=has_answer(answer_status=answer_status, answer=answer),
            answer=answer,
            origin="generated" if generated else "original",
            generated_from=parents.get(parent_id) if generated and parent_id is not None else None,
        )
    return result


async def _load_generated_from(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID], include_platform: bool = False
) -> dict[UUID, GeneratedFrom]:
    """变式父题的出处（文档名、节、题号），按父题 id。父题一定是原卷题（变式不能再生成变式）。"""
    if not question_ids:
        return {}
    rows = (
        await session.execute(
            select(Question.id, Document.name, DocumentSection.label, Question.number)
            .join(Document, Document.id == Question.document_id)
            .join(DocumentSection, DocumentSection.id == Question.section_id)
            .where(
                Question.tenant_id.in_(_tenants(tenant_id, include_platform)),
                Question.id.in_(list(dict.fromkeys(question_ids))),
            )
        )
    ).all()
    return {
        question_id: GeneratedFrom(document_name=name, section_label=label, number=number)
        for question_id, name, label, number in rows
    }


async def load_provenance(
    session: AsyncSession, *, tenant_id: UUID, questions: Sequence[Question], include_platform: bool = False
) -> dict[UUID, Provenance]:
    """这批题各自的来源与合并信息（§4.5 ``sources`` / ``merge``）。固定三条查询（其中有变式题时多一条
    取父题出处），不随题数增长。``include_platform``：题卡里有平台公共题（合并组在同一租户内，平台题的组在平台
    租户里）。"""
    tenants = _tenants(tenant_id, include_platform)
    group_ids = list(
        {question.merge_group_id for question in questions if question.merge_group_id is not None}
    )
    groups: dict[UUID, QuestionMergeGroup] = {}
    members_by_group: dict[UUID, list[UUID]] = {}
    if group_ids:
        groups = {
            group.id: group
            for group in (
                await session.execute(
                    select(QuestionMergeGroup).where(
                        QuestionMergeGroup.tenant_id.in_(tenants), QuestionMergeGroup.id.in_(group_ids)
                    )
                )
            ).scalars()
        }
        for member_id, group_id in (
            await session.execute(
                select(Question.id, Question.merge_group_id).where(
                    Question.tenant_id.in_(tenants), Question.merge_group_id.in_(group_ids)
                )
            )
        ).all():
            if group_id is not None:
                members_by_group.setdefault(group_id, []).append(member_id)
    all_ids = [question.id for question in questions] + [
        member_id for members in members_by_group.values() for member_id in members
    ]
    rows = await load_source_rows(
        session, tenant_id=tenant_id, question_ids=all_ids, include_platform=include_platform
    )

    result: dict[UUID, Provenance] = {}
    for question in questions:
        group = groups.get(question.merge_group_id) if question.merge_group_id is not None else None
        if group is None:
            own = rows.get(question.id)
            result[question.id] = Provenance(sources=(own,) if own is not None else ())
            continue
        members = [rows[member_id] for member_id in members_by_group.get(group.id, []) if member_id in rows]
        main_id = group.main_question_id
        members.sort(key=lambda row: (row.question_id != main_id, row.uploaded_at, str(row.question_id)))
        result[question.id] = Provenance(
            sources=tuple(members),
            group_id=group.id,
            main_question_id=group.main_question_id,
            pinned=group.main_pinned,
            answers_disagree=answers_disagree(row.answer for row in members if row.has_answer),
        )
    return result
