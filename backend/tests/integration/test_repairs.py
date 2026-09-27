"""jianti_adapters.admin.repairs 的注册表覆盖测试 + 三条已实现修复的 find/apply。

R6（docs/rebuild/04 §4.6）：「不要把 bootstrap 修复语句当历史垃圾删掉」——
``test_registry_covers_every_legacy_bootstrap_statement`` 硬编码了 db/bootstrap.ts
的全部 26 条语句，每条必须在 REGISTRY / OBSOLETE / PREVENTED_BY_CONSTRAINT 三张表
之一里有对应条目。删掉一条修复而不更新这三张表，这条测试立刻变红。
"""

from __future__ import annotations

from datetime import timedelta

import pytest

from jianti_adapters.admin.repairs import OBSOLETE, PREVENTED_BY_CONSTRAINT, REGISTRY

#: db/bootstrap.ts 里全部 26 条语句的清单，旧位置字符串必须和三张台账里的
#: 前半截逐字匹配（见下面测试里的规整逻辑）。#22 和 #23 是配套语句，合并成
#: REGISTRY 里同一个 "questions_invalid_number" 条目。
_ALL_LEGACY_STATEMENTS = (
    "bootstrap.ts:8-235 schemaSql 建表",
    "bootstrap.ts:237-320 upgrades 加列",
    "bootstrap.ts:337-339 cost_usd → cost_cny 回填",
    "bootstrap.ts:341 selected_model_profile_id 清空",
    "bootstrap.ts:343 document_jobs.profile_id 清空",
    "bootstrap.ts:345 删除 is_managed 模型配置",
    "bootstrap.ts:347-358 CREATE INDEX",
    "bootstrap.ts:359 installDatabaseInvariants",
    "bootstrap.ts:361 repairApprovedQuestionReviewFlags",
    "bootstrap.ts:362-376 ≥3 个任务处于 retry_wait → 自动暂停全租户",
    "bootstrap.ts:377-383 park queued/retry_wait/failed jobs of paused tenants",
    "bootstrap.ts:384-390 级联暂停 extraction_runs",
    "bootstrap.ts:391-394 answer_imports 卡在 processing → failed",
    "bootstrap.ts:395-412 document_jobs complete 但页数不符 → failed",
    "bootstrap.ts:406-412 documents reviewing/complete 但页数不符 → failed",
    "bootstrap.ts:413 repairFailedDocumentApprovals",
    "bootstrap.ts:414-421 orphaned failed runs → requeue",
    "bootstrap.ts:422-433 重新入队丢失 job 行的文档",
    "bootstrap.ts:434-437 弹文档状态回 extracting",
    "bootstrap.ts:438-443 清理 complete 状态残留的 error/lease 字段",
    "bootstrap.ts:444-491 题号去重",
    "bootstrap.ts:492-496 非法题号 → needs_attention",
    "bootstrap.ts:497-504 弹文档状态回 reviewing",
    "bootstrap.ts:505 重建唯一索引",
    "bootstrap.ts:506 归一化 role 非法值",
    "bootstrap.ts:507-516 删除重复未裁剪 asset",
)

#: 上面 26 条各自映射到的 REGISTRY 代码 / OBSOLETE / PREVENTED——手工维护，
#: 就是这份映射本身在断言"没有一条被遗忘"。
_EXPECTED_HOMES: dict[str, str] = {
    "bootstrap.ts:8-235 schemaSql 建表": "obsolete",
    "bootstrap.ts:237-320 upgrades 加列": "obsolete",
    "bootstrap.ts:337-339 cost_usd → cost_cny 回填": "obsolete",
    "bootstrap.ts:341 selected_model_profile_id 清空": "prevented",
    "bootstrap.ts:343 document_jobs.profile_id 清空": "prevented",
    "bootstrap.ts:345 删除 is_managed 模型配置": "obsolete",
    "bootstrap.ts:347-358 CREATE INDEX": "obsolete",
    "bootstrap.ts:359 installDatabaseInvariants": "obsolete",
    "bootstrap.ts:361 repairApprovedQuestionReviewFlags": "prevented",
    "bootstrap.ts:362-376 ≥3 个任务处于 retry_wait → 自动暂停全租户": "tenant_paused_on_retry_streak",
    "bootstrap.ts:377-383 park queued/retry_wait/failed jobs of paused tenants": "park_jobs_of_paused_tenant",
    "bootstrap.ts:384-390 级联暂停 extraction_runs": "cascade_pause_to_extraction_runs",
    "bootstrap.ts:391-394 answer_imports 卡在 processing → failed": "answer_imports_stuck_processing",
    "bootstrap.ts:395-412 document_jobs complete 但页数不符 → failed": (
        "document_jobs_complete_but_incomplete_pages"
    ),
    "bootstrap.ts:406-412 documents reviewing/complete 但页数不符 → failed": (
        "documents_page_count_mismatch"
    ),
    "bootstrap.ts:413 repairFailedDocumentApprovals": "prevented",
    "bootstrap.ts:414-421 orphaned failed runs → requeue": "orphaned_failed_runs_without_job",
    "bootstrap.ts:422-433 重新入队丢失 job 行的文档": "requeue_documents_missing_job_row",
    "bootstrap.ts:434-437 弹文档状态回 extracting": "bounce_requeued_documents_to_extracting",
    "bootstrap.ts:438-443 清理 complete 状态残留的 error/lease 字段": "prevented",
    "bootstrap.ts:444-491 题号去重": "prevented",
    "bootstrap.ts:492-496 非法题号 → needs_attention": "questions_invalid_number",
    "bootstrap.ts:497-504 弹文档状态回 reviewing": "questions_invalid_number",
    "bootstrap.ts:505 重建唯一索引": "prevented",
    "bootstrap.ts:506 归一化 role 非法值": "prevented",
    "bootstrap.ts:507-516 删除重复未裁剪 asset": "question_assets_duplicate_uncropped",
}


def _prefix(entry: str) -> str:
    """三张台账里的字符串是 "bootstrap.ts:341 selected_model_profile_id 清空" 这种

    "位置 + 简述"，这里取到第一个空格前的位置部分做匹配键——和 _ALL_LEGACY_STATEMENTS
    的写法保持一致，不要求简述文字逐字相同（措辞允许意译，位置不能变）。
    """
    return entry.split(" ", 1)[0]


def test_all_legacy_statements_accounted_for() -> None:
    assert len(_ALL_LEGACY_STATEMENTS) == 26, "清单本身应该恰好 26 条——先核对这份清单"
    assert set(_ALL_LEGACY_STATEMENTS) == set(_EXPECTED_HOMES), "清单与映射表不同步"


def test_registry_covers_every_legacy_bootstrap_statement() -> None:
    obsolete_prefixes = {_prefix(e) for e, _ in OBSOLETE}
    prevented_prefixes = {_prefix(e) for e, _ in PREVENTED_BY_CONSTRAINT}
    registry_codes = {r.code for r in REGISTRY}

    unaccounted: list[str] = []
    for statement, home in _EXPECTED_HOMES.items():
        prefix = _prefix(statement)
        if home == "obsolete":
            if prefix not in obsolete_prefixes:
                unaccounted.append(f"{statement} (期望在 OBSOLETE 里，没找到)")
        elif home == "prevented":
            if prefix not in prevented_prefixes:
                unaccounted.append(f"{statement} (期望在 PREVENTED_BY_CONSTRAINT 里，没找到)")
        elif home not in registry_codes:
            unaccounted.append(f"{statement} (期望在 REGISTRY 里代码为 {home!r}，没找到)")

    assert unaccounted == [], f"以下旧修复语句没有被任何台账记录: {unaccounted}"


def test_registry_entries_have_distinct_codes() -> None:
    codes = [r.code for r in REGISTRY]
    assert len(codes) == len(set(codes)), "REGISTRY 里有重复的 code"


# ── 三条已实现修复的 find/apply ──────────────────────────────────────────


def _repair(code: str):
    return next(r for r in REGISTRY if r.code == code)


async def test_documents_page_count_mismatch_find_and_apply(seed) -> None:
    bundle = await seed.bundle()
    # page_count 声明 3，但只存了 1 页——典型的上传中断。
    bundle.document.page_count = 3
    await seed.session.flush()

    repair = _repair("documents_page_count_mismatch")
    findings = await repair.find(seed.session)
    assert [f.row_id for f in findings] == [str(bundle.document.id)]

    changed = await repair.apply(seed.session, findings)
    assert changed == 1
    await seed.session.refresh(bundle.document)
    assert bundle.document.status == "failed"


async def test_documents_page_count_mismatch_no_findings_when_complete(seed) -> None:
    bundle = await seed.bundle()  # page_count=1，已经建了 1 页——一致
    repair = _repair("documents_page_count_mismatch")
    findings = await repair.find(seed.session)
    assert bundle.document.id not in {f.row_id for f in findings}


async def test_questions_invalid_number_find_and_apply(seed) -> None:
    bundle = await seed.bundle()
    bundle.document.status = "complete"
    await seed.question(bundle.document, bundle.section, "01")  # 非法：前导零
    await seed.session.flush()

    repair = _repair("questions_invalid_number")
    findings = await repair.find(seed.session)
    assert [f.row_id for f in findings] == [str(bundle.document.id)]

    changed = await repair.apply(seed.session, findings)
    assert changed == 1
    await seed.session.refresh(bundle.document)
    assert bundle.document.status == "reviewing"


async def test_question_assets_duplicate_uncropped_find_and_apply(seed) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    same_bbox = {"x": 1, "y": 2, "width": 3, "height": 4}
    first = await seed.question_asset(question, page_id=bundle.page.id, bbox=same_bbox, crop_key=None)
    dup = await seed.question_asset(question, page_id=bundle.page.id, bbox=same_bbox, crop_key=None)
    # 两行紧挨着建，Windows 的时钟分辨率下 created_at 可能相同，排序就落到随机 uuid 上——显式拉开一秒。
    dup.created_at = first.created_at + timedelta(seconds=1)
    await seed.session.flush()

    repair = _repair("question_assets_duplicate_uncropped")
    findings = await repair.find(seed.session)
    assert [f.row_id for f in findings] == [str(dup.id)]  # 保留最早一条，标记较晚那条

    changed = await repair.apply(seed.session, findings)
    assert changed == 1


async def test_stub_repairs_find_returns_empty_and_apply_raises(seed) -> None:
    """占位存根的 find() 恒为空，apply() 被调用时必须显式报错——不能悄悄什么都不做。"""
    stub = _repair("tenant_paused_on_retry_streak")
    assert stub.implemented_in_stage == "08"
    findings = await stub.find(seed.session)
    assert findings == ()
    with pytest.raises(NotImplementedError):
        await stub.apply(seed.session, [])
