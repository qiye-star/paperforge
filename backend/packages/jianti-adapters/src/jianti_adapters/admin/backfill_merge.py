"""``jianti-admin backfill-merge``：给 10f 之前入库的题补题目指纹、建合并组（``docs/rebuild/10f`` §4.5）。

合并（决策 42）发生在题目进入题库的那一刻；10f 之前已入库的文档没经过这一步，同一道题在题库里仍是几张卡。
按文档上传时间正序，对每份已入库文档的已通过题逐一走一遍 ``enter_bank``——与「完成审核并入库」同一套规则，
重复执行时已在组里的题原样跳过（``already``），不会重复建组。

演练（不带 ``--apply``）也是真的跑一遍、只是最后回滚：合并的判定依赖前面几份文档刚建的组，只读计数算不出来。

``--rebuild``（``rebuild_merge_groups``）：题目指纹的组成改了（``FINGERPRINT_VERSION`` 升级）之后用。
已存的指纹是旧版本
算的，新导入的题对不上它们，所以先解散本租户全部合并组、清空已存指纹，再照上面的顺序重新进入题库（按题目**当前**内容算）。
教师拆开过的题（``merge_opt_out``，记在题目上）照旧不参与；教师指定过的主版本（``main_pinned``）重建后若仍在组里，
就恢复为主版本并固定。
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import EnterOutcome, enter_bank_for_document, set_main
from jianti_adapters.db.enums import DocumentStatus
from jianti_adapters.db.models.bank import Question, QuestionMergeGroup
from jianti_adapters.db.models.ingestion import Document


@dataclass(frozen=True, slots=True)
class MergeBackfillResult:
    documents: int
    outcomes: Counter[EnterOutcome]


async def run_merge_backfill(session: AsyncSession, *, tenant_id: UUID) -> MergeBackfillResult:
    """在调用方的事务里跑完；提交还是回滚由调用方决定（``--apply`` 与演练）。"""
    documents = list(
        (
            await session.execute(
                select(Document)
                .where(Document.tenant_id == tenant_id, Document.status == DocumentStatus.COMPLETE)
                .order_by(Document.created_at, Document.id)
            )
        )
        .scalars()
        .all()
    )
    outcomes: Counter[EnterOutcome] = Counter()
    for document in documents:
        outcomes.update(await enter_bank_for_document(session, tenant_id=tenant_id, document=document))
    await session.flush()
    return MergeBackfillResult(documents=len(documents), outcomes=outcomes)


@dataclass(frozen=True, slots=True)
class MergeRebuildResult:
    dissolved_groups: int
    cleared_fingerprints: int
    #: 重建前教师指定过主版本的组数，以及重建后恢复成功的（那道题重建后不在任何组里就恢复不了）。
    pinned_before: int
    pinned_restored: int
    backfill: MergeBackfillResult


async def rebuild_merge_groups(session: AsyncSession, *, tenant_id: UUID) -> MergeRebuildResult:
    """解散本租户全部合并组、清空已存指纹，再按 ``run_merge_backfill`` 重新进入题库。

    最后恢复教师指定过的主版本。
    """
    pinned_mains = list(
        (
            await session.execute(
                select(QuestionMergeGroup.main_question_id).where(
                    QuestionMergeGroup.tenant_id == tenant_id, QuestionMergeGroup.main_pinned.is_(True)
                )
            )
        ).scalars()
    )
    dissolved = (
        await session.execute(
            select(func.count())
            .select_from(QuestionMergeGroup)
            .where(QuestionMergeGroup.tenant_id == tenant_id)
        )
    ).scalar_one()
    cleared = (
        await session.execute(
            select(func.count())
            .select_from(Question)
            .where(Question.tenant_id == tenant_id, Question.fingerprint.is_not(None))
        )
    ).scalar_one()
    await session.execute(
        update(Question)
        .where(Question.tenant_id == tenant_id)
        .values(merge_group_id=None, fingerprint=None)
        .execution_options(synchronize_session="fetch")
    )
    await session.execute(delete(QuestionMergeGroup).where(QuestionMergeGroup.tenant_id == tenant_id))
    await session.flush()

    backfill = await run_merge_backfill(session, tenant_id=tenant_id)

    restored = 0
    for question_id in pinned_mains:
        question = await session.get(Question, question_id)
        if question is None or question.tenant_id != tenant_id or question.merge_group_id is None:
            continue
        await set_main(session, tenant_id=tenant_id, question=question)
        restored += 1
    return MergeRebuildResult(
        dissolved_groups=int(dissolved),
        cleared_fingerprints=int(cleared),
        pinned_before=len(pinned_mains),
        pinned_restored=restored,
        backfill=backfill,
    )

