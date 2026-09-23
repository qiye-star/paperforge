"""运维修复命令：db/bootstrap.ts 里约 26 条崩溃修复语句的新家。

docs/rebuild/04 §4.6：旧系统每次启动都跑一遍这些修复，这是 SQLite 单机时代的
做法。新系统的处理方式不同：

1. **能用约束防住的，用约束防住**——见 REGISTRY 之外的 PREVENTED_BY_CONSTRAINT，
   这些语句对应的异常状态在新 schema 下根本无法写入，不需要修复命令。
2. **剩下的做成一个可手工执行的运维命令**——``uv run jianti-admin repair``。
3. **每条修复对应一份记录**（这里三张表本身）+ 已实现的那几条各有测试
   （tests/integration/test_repairs.py）。

R6：「不要把 bootstrap 修复语句当历史垃圾删掉」——``test_registry_covers_every_
legacy_bootstrap_statement`` 硬编码了全部 26 条，任何一条从这三张表里消失都会
让那条测试变红，逼着改动者显式说明它去了哪。
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Any, cast

from sqlalchemy import CursorResult, text
from sqlalchemy.ext.asyncio import AsyncSession

# ── 分类台账（R6 的硬保险）──────────────────────────────────────────────
#
# 每一项是 (旧位置, 一句话故障场景)。旧位置指 db/bootstrap.ts 里那条语句的
# 大致行号区间，方便对照原文。

#: 现在被唯一索引/CHECK/触发器结构性防住，新写入不可能再产生这种异常状态，
#: 不需要修复命令。
PREVENTED_BY_CONSTRAINT: tuple[tuple[str, str], ...] = (
    (
        "bootstrap.ts:341 selected_model_profile_id 清空",
        "tenant_settings.selected_model_profile_id 的 FK ON DELETE SET NULL 结构性保证",
    ),
    (
        "bootstrap.ts:343 document_jobs.profile_id 清空",
        "document_jobs.profile_id 若加 FK 同样走 SET NULL（本阶段暂未加，留作后续）",
    ),
    (
        "bootstrap.ts:361 repairApprovedQuestionReviewFlags",
        "0002 的 enforce_approved_is_reviewed 触发器自愈，不会再出现需要批量修复的行",
    ),
    (
        "bootstrap.ts:413 repairFailedDocumentApprovals",
        "0002 的 unapprove_questions_on_document_failure 触发器自愈",
    ),
    (
        "bootstrap.ts:438-443 清理 complete 状态残留的 error/lease 字段",
        "CHECK (status <> 'complete' OR (…全部租约字段 IS NULL)) 结构性排除",
    ),
    (
        "bootstrap.ts:444-491 题号去重",
        "UNIQUE(document_id, section_id, number) 让新的重复写入直接被数据库拒绝",
    ),
    (
        "bootstrap.ts:505 重建唯一索引",
        "0001 迁移已经按最终形态建好，不存在“先允许重复再补索引”的中间态",
    ),
    (
        "bootstrap.ts:506 归一化 role 非法值",
        "question_assets_role 的 enum_col CHECK 约束让非法 role 在写入时就被拒绝",
    ),
    (
        "bootstrap.ts:507-516 删除重复未裁剪 asset",
        "见下方 question_assets_duplicate_uncropped——仍会发生，但降级为可选修复，见该条说明",
    ),
)

#: 建表/加列/一次性回填，Alembic（0001）或决策 3（空库启动）直接接管，不再需要
#: 任何形式的运行时修复。
OBSOLETE: tuple[tuple[str, str], ...] = (
    ("bootstrap.ts:8-235 schemaSql 建表", "Alembic 0001 接管"),
    ("bootstrap.ts:237-320 upgrades 加列", "Alembic 迁移接管，新增列直接写进模型"),
    ("bootstrap.ts:337-339 cost_usd → cost_cny 回填", "决策 3：空库启动，没有旧数据要回填"),
    ("bootstrap.ts:345 删除 is_managed 模型配置", "决策 3：空库启动，is_managed 这个旧字段本身也不再存在"),
    ("bootstrap.ts:347-358 CREATE INDEX", "Alembic 0001 接管"),
    ("bootstrap.ts:359 installDatabaseInvariants", "Alembic 0002 接管（PL/pgSQL 触发器）"),
)


def _rowcount(result: object) -> int:
    """``AsyncSession.execute()`` 静态类型是通用的 ``Result[Any]``，但对一条

    DML 语句实际执行后拿到的运行时对象总是 ``CursorResult``，才有 ``.rowcount``。
    这里做一次显式 cast，避免每个 apply() 里重复同样的类型收窄样板代码。
    """
    return cast("CursorResult[Any]", result).rowcount or 0


@dataclass(frozen=True, slots=True)
class Finding:
    """``find()`` 返回的一条异常记录，供 ``--dry-run`` 展示、供 ``apply()`` 消费。"""

    description: str
    row_id: str


@dataclass(frozen=True, slots=True)
class Repair:
    """一条运维修复的完整定义。``find`` 是只读探测，``apply`` 执行实际修复。"""

    code: str
    description: str
    legacy_ref: str
    implemented_in_stage: str
    find: Callable[[AsyncSession], Awaitable[Sequence[Finding]]]
    apply: Callable[[AsyncSession, Sequence[Finding]], Awaitable[int]]


def _not_implemented_apply(stage: str) -> Callable[[AsyncSession, Sequence[Finding]], Awaitable[int]]:
    async def _apply(session: AsyncSession, findings: Sequence[Finding]) -> int:
        msg = f"这条修复要到 {stage} 阶段才实现（依赖那个阶段才建的表/字段）"
        raise NotImplementedError(msg)

    return _apply


def _stub(code: str, description: str, legacy_ref: str, stage: str) -> Repair:
    async def _find(session: AsyncSession) -> Sequence[Finding]:
        return ()

    return Repair(
        code=code,
        description=description,
        legacy_ref=legacy_ref,
        implemented_in_stage=stage,
        find=_find,
        apply=_not_implemented_apply(stage),
    )


# ── 已实现：本阶段自己的表就能支撑的三条 ──────────────────────────────


async def _find_documents_page_count_mismatch(session: AsyncSession) -> Sequence[Finding]:
    """对应 bootstrap.ts:395-412——文档的 page_count 和实际存的页数对不上，

    通常是上传中断导致缺页。用本阶段自己建的 document_integrity 视图判定，
    不用另写一遍页数统计 SQL。
    """
    rows = (
        await session.execute(
            text(
                """
                SELECT document_id
                  FROM document_integrity
                 WHERE page_count > 0 AND stored_pages <> page_count
                """
            )
        )
    ).all()
    return [Finding(description="页数与 page_count 不一致", row_id=str(r.document_id)) for r in rows]


async def _apply_documents_page_count_mismatch(session: AsyncSession, findings: Sequence[Finding]) -> int:
    if not findings:
        return 0
    ids = [f.row_id for f in findings]
    result = await session.execute(
        text(
            """
            UPDATE documents
               SET status = 'failed',
                   error = '原卷页面不完整，请重新上传同一 PDF 补齐',
                   updated_at = now()
             WHERE id = ANY(:ids) AND status IN ('reviewing', 'complete', 'extracting')
            """
        ),
        {"ids": ids},
    )
    return _rowcount(result)


async def _find_questions_invalid_number(session: AsyncSession) -> Sequence[Finding]:
    """对应 bootstrap.ts:492-504——模型输出的题号不合法（非阿拉伯数字/带前导零/负数）。

    直接查 document_section_integrity 视图的 invalid_numbers。
    """
    rows = (
        await session.execute(
            text(
                """
                SELECT DISTINCT document_id
                  FROM document_section_integrity
                 WHERE array_length(invalid_numbers, 1) > 0
                """
            )
        )
    ).all()
    return [Finding(description="存在非法题号", row_id=str(r.document_id)) for r in rows]


async def _apply_questions_invalid_number(session: AsyncSession, findings: Sequence[Finding]) -> int:
    """把非法题号的题目标记 needs_attention，并把所在文档退回 reviewing——

    对应 bootstrap.ts 里配套的两条语句（标题目 + 弹文档）。
    """
    if not findings:
        return 0
    document_ids = [f.row_id for f in findings]
    touched = await session.execute(
        text(
            """
            UPDATE questions
               SET status = 'needs_attention', needs_human_review = TRUE, updated_at = now()
             WHERE document_id = ANY(:ids) AND number !~ '^[1-9][0-9]*$'
            """
        ),
        {"ids": document_ids},
    )
    await session.execute(
        text(
            """
            UPDATE documents
               SET status = 'reviewing', updated_at = now()
             WHERE id = ANY(:ids) AND status = 'complete'
            """
        ),
        {"ids": document_ids},
    )
    return _rowcount(touched)


async def _find_question_assets_duplicate_uncropped(session: AsyncSession) -> Sequence[Finding]:
    """对应 bootstrap.ts:507-516——同一题同一页同一 kind/label/bbox 出现多条

    尚未裁剪（crop_key IS NULL）的资产，是重复框选的残留。保留最早一条。
    """
    rows = (
        await session.execute(
            text(
                """
                SELECT id
                  FROM (
                    SELECT id,
                           row_number() OVER (
                             PARTITION BY question_id, page_id, kind, label, bbox
                             ORDER BY created_at, id
                           ) AS rn
                      FROM question_assets
                     WHERE crop_key IS NULL
                  ) ranked
                 WHERE rn > 1
                """
            )
        )
    ).all()
    return [Finding(description="重复的未裁剪资产", row_id=str(r.id)) for r in rows]


async def _apply_question_assets_duplicate_uncropped(
    session: AsyncSession, findings: Sequence[Finding]
) -> int:
    if not findings:
        return 0
    ids = [f.row_id for f in findings]
    result = await session.execute(
        text("DELETE FROM question_assets WHERE id = ANY(:ids)"), {"ids": ids}
    )
    return _rowcount(result)


# ── 注册表：仍需要修复命令的 12 条（含上面 3 条已实现的）────────────────

REGISTRY: tuple[Repair, ...] = (
    Repair(
        code="documents_page_count_mismatch",
        description="文档页数与声明的 page_count 不一致（上传中断残留）",
        legacy_ref="bootstrap.ts:395-412",
        implemented_in_stage="04",
        find=_find_documents_page_count_mismatch,
        apply=_apply_documents_page_count_mismatch,
    ),
    Repair(
        code="questions_invalid_number",
        description="题目的题号不合法，且所在文档已被标记 complete",
        legacy_ref="bootstrap.ts:492-504",
        implemented_in_stage="04",
        find=_find_questions_invalid_number,
        apply=_apply_questions_invalid_number,
    ),
    Repair(
        code="question_assets_duplicate_uncropped",
        description="同一题同一位置出现多条未裁剪的重复图片资产",
        legacy_ref="bootstrap.ts:507-516",
        implemented_in_stage="04",
        find=_find_question_assets_duplicate_uncropped,
        apply=_apply_question_assets_duplicate_uncropped,
    ),
    _stub(
        "tenant_paused_on_retry_streak",
        "同租户 ≥3 个任务处于 retry_wait → 自动暂停全租户",
        "bootstrap.ts:362-376",
        "08",
    ),
    _stub(
        "park_jobs_of_paused_tenant",
        "把已暂停租户下 queued/retry_wait/failed 的任务转为 paused",
        "bootstrap.ts:377-383",
        "08",
    ),
    _stub(
        "cascade_pause_to_extraction_runs",
        "租户暂停后级联暂停其未完成的 extraction_runs",
        "bootstrap.ts:384-390",
        "08",
    ),
    _stub(
        "answer_imports_stuck_processing",
        "answer_imports 卡在 processing → 标记 failed（08 阶段起改为可回收租约）",
        "bootstrap.ts:391-394",
        "08",
    ),
    _stub(
        "document_jobs_complete_but_incomplete_pages",
        "document_jobs 标 complete 但页数与 pages 表对不上 → 标记 failed",
        "bootstrap.ts:396-405",
        "08",
    ),
    _stub(
        "orphaned_failed_runs_without_job",
        "extraction_runs 处于 failed 但找不到对应 document_jobs 行 → 重新排队",
        "bootstrap.ts:414-421",
        "08",
    ),
    _stub(
        "requeue_documents_missing_job_row",
        "文档丢失了 document_jobs 行（历史数据迁移残留）→ 重新入队",
        "bootstrap.ts:422-433",
        "08",
    ),
    _stub(
        "bounce_requeued_documents_to_extracting",
        "配套上一条：把重新入队的文档状态改回 extracting",
        "bootstrap.ts:434-437",
        "08",
    ),
)


__all__ = ["OBSOLETE", "PREVENTED_BY_CONSTRAINT", "REGISTRY", "Finding", "Repair"]
