"""``jianti-admin backfill-creator``：补齐 ``POST /documents`` 修复前漏记的上传者。

修复前 ``createDocument`` 不填 ``documents.created_by``，于是：worker 写的识题 / 分类用量 ``user_id`` 为空
（worker 的 ``TenantContext.user_id`` 取这一列）、管道落库的题目 ``created_by`` 为空——
教师在「模型用量」页只看得到 ``user_id`` 是自己的记录，这些历史用量永远不出现。

**谁上传的，库里推不出来**（一个学校租户里有多名教师，没有别的列记过上传者），所以不做自动推断，由运维**显式**
指定租户与用户，只改该租户里仍为空的行：

1. ``documents.created_by``：该租户 ``created_by IS NULL`` 的文档；
2. ``questions.created_by``：这些文档下 ``created_by IS NULL`` 的题；
3. ``usage_records.user_id``：挂在这些文档上、``user_id IS NULL`` 的用量；
4. 可选（``include_unlinked_usage``）：文档已被删掉（``document_id`` 随之 ``SET NULL``）、``user_id`` 也为空的
   worker 用量（识题 / 分类）——它们已经没有文档可循，只在运维明确要求时一并补记。

``build_backfill_plan()`` 只读计数，``apply_backfill_plan()`` 写库——与 ``reprice.py`` 同一个
「纯计划 + 薄应用」形状。
指定的用户必须是该租户的在职教师或学校管理员，否则拒绝。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, cast
from uuid import UUID

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from jianti_adapters.db.enums import MembershipRole, MembershipStatus
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.identity import TenantMember
from jianti_adapters.db.models.ingestion import Document
from jianti_domains.model_calls import UsagePurpose

#: 能被记为「上传者」的成员角色——学生不上传原卷。
UPLOADER_ROLES = frozenset({MembershipRole.TEACHER, MembershipRole.SCHOOL_ADMIN})
#: 只有 worker 产生的用量会因为漏记上传者而没有 ``user_id``（API 侧的调用都带登录用户）。
WORKER_PURPOSES = (UsagePurpose.PAGE_EXTRACTION, UsagePurpose.TAGGING)


class BackfillTargetError(ValueError):
    """指定的用户不是该租户的在职教师 / 学校管理员。"""


@dataclass(frozen=True, slots=True)
class BackfillPlan:
    tenant_id: UUID
    user_id: UUID
    documents: int
    questions: int
    usage_records: int
    include_unlinked_usage: bool = False


async def _assert_uploader(session: AsyncSession, *, tenant_id: UUID, user_id: UUID) -> None:
    member = await session.get(TenantMember, (tenant_id, user_id))
    if member is None or member.status is not MembershipStatus.ACTIVE or member.role not in UPLOADER_ROLES:
        msg = "指定的用户不是该租户的在职教师或学校管理员，拒绝补记"
        raise BackfillTargetError(msg)


def _orphan_documents(tenant_id: UUID) -> Any:
    return select(Document.id).where(Document.tenant_id == tenant_id, Document.created_by.is_(None))


def _usage_filter(tenant_id: UUID, orphans: Any, *, include_unlinked_usage: bool) -> Any:
    linked: ColumnElement[bool] = UsageRecord.document_id.in_(orphans)
    if include_unlinked_usage:
        linked = or_(
            linked,
            and_(UsageRecord.document_id.is_(None), UsageRecord.purpose.in_(WORKER_PURPOSES)),
        )
    return and_(UsageRecord.tenant_id == tenant_id, UsageRecord.user_id.is_(None), linked)


async def build_backfill_plan(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID, include_unlinked_usage: bool = False
) -> BackfillPlan:
    await _assert_uploader(session, tenant_id=tenant_id, user_id=user_id)
    orphans = _orphan_documents(tenant_id)
    documents = (
        await session.execute(select(func.count()).select_from(orphans.subquery()))
    ).scalar_one()
    questions = (
        await session.execute(
            select(func.count())
            .select_from(Question)
            .where(
                Question.tenant_id == tenant_id,
                Question.created_by.is_(None),
                Question.document_id.in_(orphans),
            )
        )
    ).scalar_one()
    usage_records = (
        await session.execute(
            select(func.count())
            .select_from(UsageRecord)
            .where(_usage_filter(tenant_id, orphans, include_unlinked_usage=include_unlinked_usage))
        )
    ).scalar_one()
    return BackfillPlan(
        tenant_id=tenant_id,
        user_id=user_id,
        documents=int(documents),
        questions=int(questions),
        usage_records=int(usage_records),
        include_unlinked_usage=include_unlinked_usage,
    )


def _rowcount(result: object) -> int:
    return cast("CursorResult[Any]", result).rowcount or 0


async def apply_backfill_plan(session: AsyncSession, plan: BackfillPlan) -> BackfillPlan:
    """按计划写库，返回**实际**改动的行数（计划之后又有人改过的行不会被重复计入）。

    先改题目与用量、最后改文档——前两步的筛选条件「挂在 ``created_by`` 为空的文档上」要在文档被改之前求值。
    """
    await _assert_uploader(session, tenant_id=plan.tenant_id, user_id=plan.user_id)
    orphans = _orphan_documents(plan.tenant_id)
    questions = await session.execute(
        update(Question)
        .where(
            Question.tenant_id == plan.tenant_id,
            Question.created_by.is_(None),
            Question.document_id.in_(orphans),
        )
        .values(created_by=plan.user_id)
    )
    usage_records = await session.execute(
        update(UsageRecord)
        .where(_usage_filter(plan.tenant_id, orphans, include_unlinked_usage=plan.include_unlinked_usage))
        .values(user_id=plan.user_id)
    )
    documents = await session.execute(
        update(Document)
        .where(Document.tenant_id == plan.tenant_id, Document.created_by.is_(None))
        .values(created_by=plan.user_id)
    )
    return BackfillPlan(
        tenant_id=plan.tenant_id,
        user_id=plan.user_id,
        documents=_rowcount(documents),
        questions=_rowcount(questions),
        usage_records=_rowcount(usage_records),
        include_unlinked_usage=plan.include_unlinked_usage,
    )
