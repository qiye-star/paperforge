"""``jianti-admin backfill-merge``：给 10f 之前入库的题补题目指纹、建合并组（``docs/rebuild/10f`` §4.5）。

合并（决策 42）发生在题目进入题库的那一刻；10f 之前已入库的文档没经过这一步，同一道题在题库里仍是几张卡。
按文档上传时间正序，对每份已入库文档的已通过题逐一走一遍 ``enter_bank``——与「完成审核并入库」同一套规则，
重复执行时已在组里的题原样跳过（``already``），不会重复建组。

演练（不带 ``--apply``）也是真的跑一遍、只是最后回滚：合并的判定依赖前面几份文档刚建的组，只读计数算不出来。
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import EnterOutcome, enter_bank_for_document
from jianti_adapters.db.enums import DocumentStatus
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
