"""智能补齐的候选池取数（docs/plan/12 Task 5，R16）。

规则（哪些题合格、怎么排、怎么分配）在 ``jianti_domains.papers.smart_fill``；这里只取数：

- 候选池条件复用 ``jianti_adapters.bank.search_repository.fill_pool_conditions``（调用方的卡片 + 学科严格等
于 +
  年级非空且属于学段 + 不带材料；docs/plan/14 A5：只含调用方可见的题，含平台公共题）；
- 排除已选的题目及它们所在合并组的全部成员（同一道题的另一份不该又被补进来）；
- 每个题型一条查询（``ORDER BY 是否被任何试卷用过 ASC, created_at DESC, id``，``LIMIT
  limit_per_type``）——固定查询条数与候选池大小无关，不随题型数量之外的因素增长；
- 多个题型的结果在 Python 里合并、按「未用过在前、再按 ``created_at`` 新的在前」重新排序（题型之间
  各自的 200 条 cap 独立，合并只重排不去重——不同题型的 id 本就不会重复）。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from uuid import UUID

from sqlalchemy import exists, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.search_repository import fill_pool_conditions
from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import PaperItem
from jianti_domains.enums import QuestionType
from jianti_domains.papers.smart_fill import FillCandidate
from jianti_domains.taxonomy import EducationStage

#: 每个题型最多取多少道候选（R16）。
DEFAULT_LIMIT_PER_TYPE = 200


async def load_fill_candidates(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    user_id: UUID | None,
    subject: str,
    stage: EducationStage,
    types: Sequence[QuestionType],
    exclude_question_ids: Sequence[UUID],
    limit_per_type: int = DEFAULT_LIMIT_PER_TYPE,
) -> list[FillCandidate]:
    if not types:
        return []
    excluded = list(dict.fromkeys(exclude_question_ids))
    exclusion_conditions = []
    if excluded:
        group_ids = select(Question.merge_group_id).where(
            Question.tenant_id.in_(readable_tenant_ids(tenant_id)),
            Question.id.in_(excluded),
            Question.merge_group_id.is_not(None),
        )
        exclusion_conditions = [
            Question.id.not_in(excluded),
            or_(Question.merge_group_id.is_(None), Question.merge_group_id.not_in(group_ids)),
        ]
    base_conditions = fill_pool_conditions(tenant_id, user_id=user_id, subject=subject, stage=stage)
    used_before = exists(
        select(PaperItem.paper_id).where(
            PaperItem.tenant_id == tenant_id, PaperItem.question_id == Question.id
        )
    )

    rows: list[tuple[UUID, QuestionType, bool, datetime]] = []
    for question_type in types:
        stmt = (
            select(Question.id, Question.type, used_before, Question.created_at)
            .join(Document, Document.id == Question.document_id)
            .join(DocumentSection, DocumentSection.id == Question.section_id)
            .where(*base_conditions, *exclusion_conditions, Question.type == question_type)
            .order_by(used_before.asc(), Question.created_at.desc(), Question.id)
            .limit(limit_per_type)
        )
        for question_id, question_type_value, was_used, created_at in (await session.execute(stmt)).all():
            rows.append((question_id, question_type_value, was_used, created_at))

    # 合并排序：先按 id 稳定打底，再按 created_at 降序（稳定排序保留同一时刻内 id 序），
    # 最后按「是否用过」升序（稳定排序保留前一步排好的 created_at 序）。
    rows.sort(key=lambda row: str(row[0]))
    rows.sort(key=lambda row: row[3], reverse=True)
    rows.sort(key=lambda row: row[2])
    return [FillCandidate(question_id=row[0], type=QuestionType(row[1])) for row in rows]


__all__ = ["DEFAULT_LIMIT_PER_TYPE", "load_fill_candidates"]
