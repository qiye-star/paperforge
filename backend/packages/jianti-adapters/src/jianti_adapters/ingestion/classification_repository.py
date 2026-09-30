"""``ClassificationRepositoryPort`` 的 PostgreSQL 实现——docs/rebuild/10d §四（决策 27/28/30）。

读：文档年级、分节（含当前学科候选）、题目（题干/选项/答案 + 是否锁定）、本租户在 ``tag_catalog``
里自定义追加的标签。写：一个事务里改节学科与「学科待确认」、挂 ``ai`` 标签、重写「AI 建议」。

**锁 = 题上已经有标签**：分类只做「给没有标签的题补标签」，从不改动已有的标签。**不因为题目是
approved 就跳过**——识题当下的 approved 绝大多数是本次两路一致自动入库的（真卷实测约九成），跳过它们
等于不打标签；标签是可增删的归类信息，给一道已审过、还没有标签的题补标签不推翻任何教师的决定。
**落库时再核一次锁**：分类调用要跑几秒到几十秒，教师可能在这期间手工挂过标签——``load`` 时没锁的题，
``apply`` 时已有标签的一律跳过。

与 ``SqlExtractionRepository`` 同一条租约纪律：带 ``lease_owner`` 时每个写事务先 ``assert_lease``，
僵尸 worker 写不进来。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.admin.tag_catalog import load_catalog_vocabulary
from jianti_adapters.db.models.bank import Question, QuestionTag, QuestionTagSuggestion, Tag
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.session import session_scope
from jianti_adapters.queue import lease
from jianti_core.time import now
from jianti_domains.enums import TagSource
from jianti_domains.ingestion.classification import (
    ClassificationInput,
    ClassificationOutcome,
    QuestionInput,
    SectionInput,
    TagAssignment,
)
from jianti_domains.taxonomy import SUBJECTS, preset_tags, stage_from_grade


def _option_text(option: Any) -> str:
    if isinstance(option, dict):
        key, content = option.get("key", ""), option.get("content", "")
        return f"{key}. {content}".strip()
    return str(option)


class SqlClassificationRepository:
    def __init__(self, *, tenant_id: UUID, document_id: UUID, lease_owner: str | None = None) -> None:
        self._tenant_id = tenant_id
        self._document_id = document_id
        self._lease_owner = lease_owner

    async def _assert_lease(self, session: AsyncSession) -> None:
        if self._lease_owner is not None:
            await lease.assert_lease(session, self._document_id, self._lease_owner, now=now())

    async def _locked_question_ids(self, session: AsyncSession, question_ids: Sequence[UUID]) -> set[UUID]:
        """已经挂了任何标签的题——分类不碰它们（见模块 docstring「锁」一节）。"""
        if not question_ids:
            return set()
        tagged = (
            await session.execute(
                select(QuestionTag.question_id)
                .where(
                    QuestionTag.tenant_id == self._tenant_id,
                    QuestionTag.question_id.in_(list(question_ids)),
                )
                .distinct()
            )
        ).scalars()
        return set(tagged)

    async def load_classification_input(self) -> ClassificationInput:
        async with session_scope() as session:
            document = (
                await session.execute(
                    select(Document).where(
                        Document.id == self._document_id, Document.tenant_id == self._tenant_id
                    )
                )
            ).scalar_one()
            sections = (
                (
                    await session.execute(
                        select(DocumentSection)
                        .where(
                            DocumentSection.tenant_id == self._tenant_id,
                            DocumentSection.document_id == self._document_id,
                        )
                        .order_by(DocumentSection.ordinal)
                    )
                )
                .scalars()
                .all()
            )
            questions = (
                (
                    await session.execute(
                        select(Question).where(
                            Question.tenant_id == self._tenant_id, Question.document_id == self._document_id
                        )
                    )
                )
                .scalars()
                .all()
            )
            locked = await self._locked_question_ids(session, [question.id for question in questions])
            stage = stage_from_grade(document.grade)
            catalog = await load_catalog_vocabulary(session, tenant_id=self._tenant_id, stage=stage)

        # 目录追加 = 平台租户 ∪ 本租户在用行，去掉本来就在代码预置里的名字（词表本身再保序去重）；
        # 已停用的名字单独带下去，从词表里剔除（阶段 14 D2）。
        custom: dict[str, tuple[str, ...]] = {}
        retired: dict[str, tuple[str, ...]] = {}
        for subject, vocabulary in catalog.items():
            presets = set(preset_tags(subject, stage)) if subject in SUBJECTS else set()
            extras = tuple(name for name in vocabulary.active if name not in presets)
            if extras:
                custom[subject] = extras
            if vocabulary.retired:
                retired[subject] = vocabulary.retired
        ordered = sorted(
            questions, key=lambda q: (q.section_id, int(q.number) if q.number.isdigit() else 10**6, q.number)
        )
        return ClassificationInput(
            grade=document.grade,
            sections=tuple(
                SectionInput(
                    id=section.id,
                    ordinal=section.ordinal,
                    label=section.label,
                    subject=section.subject,
                    is_question_section=section.is_question_section,
                )
                for section in sections
            ),
            questions=tuple(
                QuestionInput(
                    id=question.id,
                    section_id=question.section_id,
                    number=question.number,
                    stem=question.stem,
                    options=tuple(_option_text(option) for option in question.options or ()),
                    answer=question.answer,
                    locked=question.id in locked,
                )
                for question in ordered
            ),
            custom_vocabulary=custom,
            retired_vocabulary=retired,
        )

    async def _tag_ids(self, session: AsyncSession, names: set[str]) -> dict[str, UUID]:
        """按 ``(tenant_id, name)`` get-or-create——与 ``persist_question`` 挂标签同一写法。"""
        ids: dict[str, UUID] = {}
        for name in sorted(names):
            stmt = (
                pg_insert(Tag)
                .values(id=uuid4(), tenant_id=self._tenant_id, name=name, created_at=now())
                .on_conflict_do_update(index_elements=[Tag.tenant_id, Tag.name], set_={"name": name})
                .returning(Tag.id)
            )
            ids[name] = (await session.execute(stmt)).scalar_one()
        return ids

    async def apply_classification(self, outcome: ClassificationOutcome) -> None:
        involved = {item.question_id for item in (*outcome.applied, *outcome.suggestions)}
        async with session_scope() as session:
            await self._assert_lease(session)

            for decision in outcome.subjects:
                if decision.subject is None:
                    continue
                await session.execute(
                    update(DocumentSection)
                    .where(
                        DocumentSection.id == decision.section_id,
                        DocumentSection.tenant_id == self._tenant_id,
                        DocumentSection.document_id == self._document_id,
                    )
                    .values(subject=decision.subject, subject_needs_review=decision.needs_review)
                )

            if not involved:
                return
            locked = await self._locked_question_ids(session, sorted(involved))
            applied: list[TagAssignment] = [
                item for item in outcome.applied if item.question_id not in locked
            ]
            tag_ids = await self._tag_ids(session, {item.name for item in applied})
            for item in applied:
                await session.execute(
                    pg_insert(QuestionTag)
                    .values(
                        tenant_id=self._tenant_id,
                        question_id=item.question_id,
                        tag_id=tag_ids[item.name],
                        source=TagSource.AI,
                    )
                    .on_conflict_do_nothing(index_elements=[QuestionTag.question_id, QuestionTag.tag_id])
                )

            # 「AI 建议」整体重写：只保留这一次的结论，不和上一次识别的建议混在一起。
            open_questions = sorted(involved - locked)
            if open_questions:
                await session.execute(
                    delete(QuestionTagSuggestion).where(
                        QuestionTagSuggestion.tenant_id == self._tenant_id,
                        QuestionTagSuggestion.question_id.in_(open_questions),
                    )
                )
            applied_names = {(item.question_id, item.name) for item in applied}
            moment = now()
            for item in outcome.suggestions:
                if item.question_id in locked or (item.question_id, item.name) in applied_names:
                    continue
                await session.execute(
                    pg_insert(QuestionTagSuggestion)
                    .values(
                        id=uuid4(),
                        tenant_id=self._tenant_id,
                        question_id=item.question_id,
                        name=item.name,
                        confidence=item.confidence,
                        reason=item.reason,
                        created_at=moment,
                    )
                    .on_conflict_do_nothing(
                        index_elements=[QuestionTagSuggestion.question_id, QuestionTagSuggestion.name]
                    )
                )


__all__ = ["SqlClassificationRepository"]
