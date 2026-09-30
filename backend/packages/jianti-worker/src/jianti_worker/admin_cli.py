"""``jianti-admin repair``：docs/rebuild/04 §4.6 的运维修复命令。

旧系统在每次启动时跑约 26 条 bootstrap 修复语句（db/bootstrap.ts），那是 SQLite
单机时代的做法。新系统改为一个可手工执行的命令：默认 ``--dry-run`` 只报告，
``--apply --yes`` 才真正写库，且在 ``production`` 环境下硬性拒绝执行——修复
异常状态是一个需要人盯着做的操作，不该在部署流水线里静默跑。

用法::

    uv run jianti-admin repair --list
    uv run jianti-admin repair --dry-run
    uv run jianti-admin repair --only documents_page_count_mismatch --dry-run
    uv run jianti-admin repair --only documents_page_count_mismatch --apply --yes

``jianti-admin seed-demo``：docs/rebuild/05 的开发用示例数据播种，见
``jianti_adapters.admin.seed_demo`` 模块文档字符串。同样在 ``production`` 环境下拒绝执行——
这不是一个应该出现在真实部署里的命令。

用法::

    uv run jianti-admin seed-demo --teacher-casdoor-id <真实登录过一次后拿到的 sub>
    uv run jianti-admin seed-demo --school-admin-casdoor-id <sub> --student-casdoor-id <sub>

``jianti-admin gc-objects``：docs/rebuild/06 §4.6 的对象回收（mark-sweep），见
``jianti_adapters.admin.gc_objects`` 模块文档字符串。默认 ``--dry-run`` 只报告，
``--apply --yes`` 才真正删除；``production`` 环境下同样拒绝 ``--apply``。

用法::

    uv run jianti-admin gc-objects --dry-run
    uv run jianti-admin gc-objects --bucket documents --grace-hours 24 --dry-run
    uv run jianti-admin gc-objects --apply --yes --max-delete 500

``jianti-admin reprice``：docs/rebuild/07 §4.4 / §7 的历史用量重算，见
``jianti_adapters.admin.reprice`` 模块文档字符串。改了某条 model profile 的单价之后，
把它已有的 ``usage_records`` 按**当前**单价重新快照并重算 ``cost_cny``。默认
``--dry-run`` 只报告每条 profile 命中行数与旧→新合计差额，``--apply --yes`` 才真正写库。

⚠️ **与另外三个命令刻意不同：这个命令不加 production 环境禁令**——它存在的全部理由
就是「运营在生产环境改了单价，需要重算真实账单」，禁掉等于交付一个永远用不上的命令。
护栏改为：默认 dry-run、``--apply`` 必须配 ``--yes``、``--max-rows`` 命中即中止、
``--apply`` 前打印目标库 host/dbname。

用法::

    uv run jianti-admin reprice --profile-id <id> --dry-run
    uv run jianti-admin reprice --profile-id <id> --from 2026-01-01 --to 2026-01-31 --dry-run
    uv run jianti-admin reprice --profile-id <id> --profile-id <id2> --apply --yes

``jianti-admin backfill-creator``：补齐 ``POST /documents`` 修复前漏记的上传者（识题用量因此不归属任何教师，
「模型用量」页不涨），见 ``jianti_adapters.admin.backfill_creator`` 模块文档字符串。上传者库里推不出来，
必须显式给出租户与用户；默认 dry-run，``--apply --yes`` 才写库。

用法::

    uv run jianti-admin backfill-creator --tenant-id <id> --user-id <id>
    uv run jianti-admin backfill-creator --tenant-id <id> --user-id <id> --apply --yes

``jianti-admin backfill-fingerprints``：给 10f 之前入过队的文档补逐页文字指纹（整卷内容查重的候选，
``docs/rebuild/10f`` §三），见 ``jianti_adapters.admin.backfill_fingerprints``。默认 dry-run。

用法::

    uv run jianti-admin backfill-fingerprints --tenant-id <id>
    uv run jianti-admin backfill-fingerprints --tenant-id <id> --apply --yes

``jianti-admin backfill-merge``：给 10f 之前入库的题补题目指纹、建合并组（同一道题在题库里只显示一张卡，
``docs/rebuild/10f`` §四），见 ``jianti_adapters.admin.backfill_merge``。默认演练（跑完即回滚）。

用法::

    uv run jianti-admin backfill-merge --tenant-id <id>
    uv run jianti-admin backfill-merge --tenant-id <id> --apply --yes
    uv run jianti-admin backfill-merge --tenant-id <id> --rebuild --apply --yes   # 题目指纹版本升级后

``jianti-admin purge-tenants``：软删除满 90 天的租户真删（阶段 14 B1，``docs/plan/14`` R1），见
``jianti_adapters.admin.purge_tenants`` 模块文档字符串。默认只演练（列出租户与各表行数），
``--apply --yes`` 才真正删除，且**两个开关缺一不可**；被外键约束阻塞时整体回滚并列出阻塞项。

用法::

    uv run jianti-admin purge-tenants
    uv run jianti-admin purge-tenants --apply --yes

``jianti-admin seed-paper-presets``：阶段 14 D3，把前端冻结的 4 套组卷预设播种为 ``paper_preset_versions``
的 v1（已发布，平台租户下），见 ``jianti_adapters.admin.seed_paper_presets``。幂等，只补缺、从不覆盖，
production 环境同样可跑。

用法::

    uv run jianti-admin seed-paper-presets
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import select

from jianti_adapters.admin.backfill_creator import (
    BackfillTargetError,
    apply_backfill_plan,
    build_backfill_plan,
)
from jianti_adapters.admin.backfill_fingerprints import apply_fingerprint_plan, build_fingerprint_plan
from jianti_adapters.admin.backfill_merge import MergeBackfillResult, rebuild_merge_groups, run_merge_backfill
from jianti_adapters.admin.gc_objects import apply_gc_plan, build_gc_plan
from jianti_adapters.admin.purge_tenants import PurgeBlockedError, apply_purge_plan, build_purge_plan
from jianti_adapters.admin.repairs import REGISTRY, Repair
from jianti_adapters.admin.reprice import apply_reprice_plan, build_reprice_plan
from jianti_adapters.admin.seed_demo import (
    DEMO_ROLES,
    TENANT_HOME_NAME,
    ensure_demo_account,
    ensure_demo_student,
    ensure_demo_tenants,
    ensure_school_mode,
)
from jianti_adapters.admin.seed_paper_presets import load_v1_presets, seed_paper_presets
from jianti_adapters.admin.seed_tag_catalog import preset_catalog_rows, seed_tag_catalog
from jianti_adapters.db.enums import MembershipRole
from jianti_adapters.db.models.ingestion import Document, DocumentJob
from jianti_adapters.db.session import session_scope
from jianti_adapters.ingestion.classification_repository import SqlClassificationRepository
from jianti_adapters.storage.factory import get_storage
from jianti_core.config import settings
from jianti_domains.billing.periods import reprice_window
from jianti_domains.ingestion.classification import classify_document
from jianti_domains.storage_keys import UPLOAD_GRACE_HOURS, Bucket
from jianti_worker.tasks.extraction import _build_model


def _implemented(repair: Repair) -> bool:
    """区分"已实现"和"占位存根"——存根的 find() 恒返回空，apply() 恒抛

    NotImplementedError，用 implemented_in_stage 是否是本阶段（"04"）来判断，
    比试着调用它更直接。
    """
    return repair.implemented_in_stage == "04"


async def _run_list() -> int:
    for repair in REGISTRY:
        flag = "已实现" if _implemented(repair) else f"占位（{repair.implemented_in_stage} 阶段实现）"
        print(f"{repair.code:45s} {flag:20s} {repair.description}")
    return 0


async def _run_check(codes: list[str] | None, *, apply_changes: bool) -> int:
    if apply_changes and settings.environment == "production":
        print("production 环境下不允许执行 --apply，先在 staging 验证过再手工操作。", file=sys.stderr)
        return 2

    selected = [r for r in REGISTRY if codes is None or r.code in codes]
    if codes:
        missing = set(codes) - {r.code for r in selected}
        if missing:
            print(f"未知的修复代码: {sorted(missing)}", file=sys.stderr)
            return 2

    total_changed = 0
    async with session_scope() as session:
        for repair in selected:
            if not _implemented(repair):
                print(f"[跳过] {repair.code}：{repair.implemented_in_stage} 阶段才实现")
                continue
            findings = await repair.find(session)
            print(f"[{repair.code}] 发现 {len(findings)} 条: {repair.description}")
            for finding in findings:
                print(f"    - {finding.row_id}: {finding.description}")
            if apply_changes and findings:
                changed = await repair.apply(session, findings)
                total_changed += changed
                print(f"    → 已修复 {changed} 条")
    if apply_changes:
        print(f"合计修复 {total_changed} 条")
    return 0


def _seed_demo_flag(flag_name: str) -> str:
    return f"--{flag_name}-casdoor-id"


async def _run_reclassify(document_ids: list[str]) -> int:
    """对已识别完的文档重跑一次学科判定 + 标签分类（docs/rebuild/10d §四）。

    词表变化、分类规则调整之后用。

    与 worker 同一条编排（``classify_document`` + ``SqlClassificationRepository``），
    模型用该文档识题时的配置；
    不持租约（这时没有识题任务在跑），已经有标签的题照样跳过。计量用途 ``tagging``，会产生真实调用费用。
    """
    for raw_id in document_ids:
        document_id = UUID(raw_id)
        async with session_scope() as session:
            document = (
                await session.execute(select(Document).where(Document.id == document_id))
            ).scalar_one()
            job = (
                await session.execute(select(DocumentJob).where(DocumentJob.document_id == document_id))
            ).scalar_one_or_none()
        model, profile = await _build_model(
            tenant_id=document.tenant_id,
            requested_profile_id=job.profile_id if job is not None else None,
            created_by=document.created_by,
        )
        outcome = await classify_document(
            repo=SqlClassificationRepository(tenant_id=document.tenant_id, document_id=document_id),
            model=model,
            profile=profile,
            document_id=document_id,
        )
        print(
            f"{document.name}：调用 {outcome.calls} 次，挂上 {len(outcome.applied)} 个标签，"
            f"AI 建议 {len(outcome.suggestions)} 条，丢弃 {outcome.dropped} 条，"
            f"节学科 {[(d.subject, d.needs_review) for d in outcome.subjects]}"
        )
    return 0


async def _run_seed_tag_catalog() -> int:
    """幂等：只补缺的行，从不删除（见 ``jianti_adapters.admin.seed_tag_catalog``）。"""
    async with session_scope() as session:
        inserted = await seed_tag_catalog(session)
    print(f"平台预置标签：共 {len(preset_catalog_rows())} 条，本次新插入 {inserted} 条")
    return 0


async def _run_seed_paper_presets() -> int:
    """幂等：只补缺的 v1 行，从不覆盖（见 ``jianti_adapters.admin.seed_paper_presets``）。"""
    async with session_scope() as session:
        inserted = await seed_paper_presets(session)
    print(f"组卷预设 v1：共 {len(load_v1_presets())} 套，本次新插入 {inserted} 套")
    return 0


async def _run_seed_demo(casdoor_ids: dict[str, str]) -> int:
    if settings.environment == "production":
        print(
            "production 环境下不允许执行 seed-demo——这不是一个应该出现在真实部署里的命令。",
            file=sys.stderr,
        )
        return 2

    async with session_scope() as session:
        tenants = await ensure_demo_tenants(session)
        print(f"租户就绪：{', '.join(tenants)}")

        home_tenant = tenants[TENANT_HOME_NAME]
        await ensure_school_mode(session, home_tenant)
        print(f"[已设置] {home_tenant.name}：teacher_mode=school")
        seeded = 0
        for role in DEMO_ROLES:
            casdoor_id = casdoor_ids.get(role.flag_name)
            if not casdoor_id:
                print(f"[跳过] {role.flag_name}：未传 {_seed_demo_flag(role.flag_name)}")
                continue
            user = await ensure_demo_account(session, role, casdoor_id, home_tenant)
            membership = f"member of {home_tenant.name}" if role.membership_role else "no tenant (ops)"
            print(f"[已同步] {role.flag_name} -> user_id={user.id} pool={role.pool.value} {membership}")
            if role.membership_role is MembershipRole.STUDENT:
                student = await ensure_demo_student(session, home_tenant, user)
                print(f"[已关联] 学生档案 {student.student_no}「{student.name}」 -> student_id={student.id}")
            seeded += 1

    if seeded == 0:
        print("一个账号都没传 casdoor_id，只建了租户。用 --list 看可用的 flag。", file=sys.stderr)
    return 0


#: CLI 的 --bucket 值 → 存储层的 Bucket 枚举。故意把 "public" 也收进 argparse 的合法
#: choices 里（而不是让 argparse 自己报"invalid choice"），这样能给出比默认错误更有用的
#: 提示——见下面的显式拒绝分支。
_GC_BUCKET_CHOICES: dict[str, Bucket] = {"documents": Bucket.DOCUMENTS, "uploads": Bucket.UPLOADS}


async def _run_gc_objects(
    bucket_names: list[str] | None, *, grace_hours: int, max_delete: int, apply_changes: bool
) -> int:
    if apply_changes and settings.environment == "production":
        print("production 环境下不允许执行 --apply，先在 staging 验证过再手工操作。", file=sys.stderr)
        return 2

    if bucket_names and "public" in bucket_names:
        print(
            "jianti-public 桶本阶段不支持 GC——没有任何东西定义过引用集，在引用集不完整的"
            "前提下跑 GC 是这个命令能做的最高风险操作，留给 14 阶段。",
            file=sys.stderr,
        )
        return 2

    if bucket_names:
        unknown = set(bucket_names) - set(_GC_BUCKET_CHOICES)
        if unknown:
            print(f"未知的 --bucket 值: {sorted(unknown)}（可选 documents/uploads）", file=sys.stderr)
            return 2
        buckets = [_GC_BUCKET_CHOICES[name] for name in bucket_names]
    else:
        buckets = list(_GC_BUCKET_CHOICES.values())

    storage = get_storage()
    total_deleted = 0
    async with session_scope() as session:
        for bucket in buckets:
            plan = await build_gc_plan(
                session, storage, bucket=bucket, grace_hours=grace_hours, max_delete=max_delete
            )
            print(
                f"[{bucket.value}] 扫描 {plan.scanned} 个对象，引用集 {plan.referenced} 条，"
                f"孤儿 {len(plan.orphans)} 个，宽限期内跳过 {plan.skipped_young} 个"
            )
            if plan.aborted_reason is not None:
                print(f"    中止：{plan.aborted_reason}", file=sys.stderr)
                continue
            for orphan in plan.orphans:
                print(f"    - {orphan.key}（{orphan.size} 字节，{orphan.last_modified.isoformat()}）")
            if apply_changes and plan.orphans:
                deleted = await apply_gc_plan(storage, plan, max_delete=max_delete)
                total_deleted += deleted
                print(f"    → 已删除 {deleted} 个")
    if apply_changes:
        print(f"合计删除 {total_deleted} 个对象")
    return 0


def _target_db_summary() -> str:
    """``--apply`` 真正写库之前打印的目标库身份——只给 host/port/dbname，不带账号密码。

    这条护栏跟 ``--max-rows`` 中止是同一类事故预防：CLI 读的 DSN 来自环境变量，
    一次 shell 里忘了切 profile 就可能对着错误的库跑 reprice。
    """
    parsed = urlsplit(settings.database_url)
    dbname = parsed.path.lstrip("/")
    return f"{parsed.hostname}:{parsed.port}/{dbname}"


async def _run_reprice(
    raw_profile_ids: list[str],
    *,
    from_date: str | None,
    to_date: str | None,
    max_rows: int,
    apply_changes: bool,
) -> int:
    window = reprice_window(from_date, to_date)

    if apply_changes:
        print(f"目标库：{_target_db_summary()}")

    async with session_scope() as session:
        plans = []
        aborted = False
        for raw_id in raw_profile_ids:
            profile_id = UUID(raw_id)
            plan = await build_reprice_plan(session, profile_id, window=window, max_rows=max_rows)
            plans.append(plan)
            if plan.aborted_reason is not None:
                print(f"[{profile_id}] 中止：{plan.aborted_reason}", file=sys.stderr)
                aborted = True
                continue
            delta = plan.new_total - plan.old_total
            print(
                f"[{profile_id}] 命中 {plan.row_count} 行，旧合计 {plan.old_total} → "
                f"新合计 {plan.new_total}（差额 {delta:+}）"
            )

        if aborted:
            print("存在中止的 profile，本次未应用任何改动。", file=sys.stderr)
            return 2

        if apply_changes:
            total_changed = 0
            for plan in plans:
                total_changed += await apply_reprice_plan(session, plan)
            print(f"合计已重算 {total_changed} 行")

    return 0


async def _run_backfill_creator(
    tenant_id: UUID, user_id: UUID, *, include_unlinked_usage: bool, apply_changes: bool
) -> int:
    async with session_scope() as session:
        try:
            plan = await build_backfill_plan(
                session, tenant_id=tenant_id, user_id=user_id, include_unlinked_usage=include_unlinked_usage
            )
        except BackfillTargetError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        mode = "将补记" if apply_changes else "[dry-run] 可补记"
        print(
            f"{mode}：文档 {plan.documents} 份、题目 {plan.questions} 道、用量 {plan.usage_records} 条"
            f"（租户 {tenant_id} → 用户 {user_id}）"
        )
        if apply_changes:
            done = await apply_backfill_plan(session, plan)
            print(f"已补记：文档 {done.documents} 份、题目 {done.questions} 道、用量 {done.usage_records} 条")
    return 0


async def _run_backfill_fingerprints(tenant_id: UUID, *, apply_changes: bool) -> int:
    async with session_scope() as session:
        plan = await build_fingerprint_plan(session, tenant_id=tenant_id)
        mode = "将补算" if apply_changes else "[dry-run] 可补算"
        print(f"{mode}：{len(plan.document_ids)} 份文档的逐页指纹（租户 {tenant_id}）")
        if apply_changes:
            written = await apply_fingerprint_plan(session, plan)
            print(f"已补算：{written} 份")
    return 0


def _print_merge_outcomes(mode: str, result: MergeBackfillResult, tenant_id: UUID) -> None:
    outcomes = result.outcomes
    print(
        f"{mode}：已入库文档 {result.documents} 份；新建组 {outcomes['created']}、"
        f"加入已有组 {outcomes['joined']}、加入并改为显示新的一份 {outcomes['switched']}、"
        f"不合并 {outcomes['single']}、"
        f"原本就在组里 {outcomes['already']}（租户 {tenant_id}）"
    )


async def _run_backfill_merge(tenant_id: UUID, *, rebuild: bool, apply_changes: bool) -> int:
    mode = "已执行" if apply_changes else "[dry-run] 将会"
    async with session_scope() as session:
        if rebuild:
            rebuilt = await rebuild_merge_groups(session, tenant_id=tenant_id)
            print(
                f"{mode}：解散合并组 {rebuilt.dissolved_groups} 个、"
                f"清空指纹 {rebuilt.cleared_fingerprints} 道；"
                f"教师指定的主版本 {rebuilt.pinned_before} 组，重建后恢复 {rebuilt.pinned_restored} 组"
            )
            _print_merge_outcomes(f"{mode}（重建）", rebuilt.backfill, tenant_id)
        else:
            _print_merge_outcomes(mode, await run_merge_backfill(session, tenant_id=tenant_id), tenant_id)
        if not apply_changes:
            await session.rollback()
    return 0


async def _run_purge_tenants(*, apply_changes: bool) -> int:
    async with session_scope() as session:
        plan = await build_purge_plan(session)
        print(f"清理线：软删除早于 {plan.cutoff.isoformat()} 的租户，共 {len(plan.tenants)} 个")
        for item in plan.tenants:
            deleted = item.deleted_at.isoformat()
            print(f"  {item.tenant_id}  {item.name}  删除于 {deleted}  共 {item.total_rows} 行")
            for table, count in sorted(item.row_counts.items()):
                print(f"      {table}: {count}")
        if not apply_changes:
            print("[dry-run] 未删除任何数据；确认无误后加 --apply --yes")
            return 0
        try:
            purged = await apply_purge_plan(session, plan)
        except PurgeBlockedError as exc:
            for blocker in exc.blockers:
                print(f"阻塞：租户 {blocker.tenant_id} 在 {blocker.table}：{blocker.reason}", file=sys.stderr)
            print("已整体回滚，本次未删除任何租户。", file=sys.stderr)
            return 2
        print(f"已清理 {len(purged)} 个租户（对象存储里的文件由 gc-objects 回收）")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="jianti-admin")
    subparsers = parser.add_subparsers(dest="command", required=True)

    repair = subparsers.add_parser("repair", help="运维修复命令（docs/rebuild/04 §4.6）")
    repair.add_argument("--list", action="store_true", help="列出全部已注册的修复项")
    repair.add_argument("--only", action="append", help="只处理指定代码的修复项，可重复传多次")
    repair.add_argument("--apply", action="store_true", help="实际执行修复，默认只是 --dry-run 报告")
    repair.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要写库")

    seed_demo = subparsers.add_parser("seed-demo", help="开发用示例数据播种（docs/rebuild/05，仅开发环境）")
    for role in DEMO_ROLES:
        seed_demo.add_argument(
            _seed_demo_flag(role.flag_name),
            metavar="SUB",
            help=f"{role.display_name}（{role.flag_name}）的真实 Casdoor sub，走过一次登录后才能拿到",
        )

    subparsers.add_parser(
        "seed-tag-catalog", help="把系统预置标签播种到平台租户的 tag_catalog（docs/rebuild/10d §四，幂等）"
    )
    subparsers.add_parser(
        "seed-paper-presets",
        help="把前端冻结的 4 套组卷预设播种为平台预设 v1（阶段 14 D3，幂等）",
    )
    reclassify = subparsers.add_parser(
        "reclassify", help="对已识别的文档重跑学科判定 + 标签分类（docs/rebuild/10d §四，会产生模型调用费用）"
    )
    reclassify.add_argument("--document-id", action="append", required=True, help="文档 id，可重复传多次")

    gc_objects = subparsers.add_parser("gc-objects", help="对象回收，mark-sweep（docs/rebuild/06 §4.6）")
    gc_objects.add_argument(
        "--bucket",
        action="append",
        choices=["documents", "uploads", "public"],
        help="只处理指定桶，可重复传多次；不传则处理 documents 与 uploads 两个",
    )
    gc_objects.add_argument(
        "--grace-hours", type=int, default=UPLOAD_GRACE_HOURS, help=f"宽限期小时数，默认 {UPLOAD_GRACE_HOURS}"
    )
    gc_objects.add_argument("--max-delete", type=int, default=1000, help="孤儿数上限，超过则中止，默认 1000")
    gc_objects.add_argument("--apply", action="store_true", help="实际执行删除，默认只是 --dry-run 报告")
    gc_objects.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要删")

    reprice = subparsers.add_parser("reprice", help="历史用量重算（docs/rebuild/07 §4.4）")
    reprice.add_argument(
        "--profile-id", action="append", required=True, help="要重算的 model profile id，可重复传多次"
    )
    reprice.add_argument(
        "--from", dest="from_date", metavar="YYYY-MM-DD", help="窗口起点（含当天），不传则不设下界"
    )
    reprice.add_argument(
        "--to", dest="to_date", metavar="YYYY-MM-DD", help="窗口终点（含当天），不传则不设上界"
    )
    reprice.add_argument(
        "--max-rows", type=int, default=100_000, help="命中行数上限，超过则中止，默认 100000"
    )
    reprice.add_argument("--apply", action="store_true", help="实际写库，默认只是 --dry-run 报告")
    reprice.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要写库")

    backfill = subparsers.add_parser(
        "backfill-creator",
        help="补记修复前漏掉的上传者（文档 / 题目 created_by、识题用量 user_id），需显式指定租户与用户",
    )
    backfill.add_argument("--tenant-id", type=UUID, required=True, help="租户 id")
    backfill.add_argument(
        "--user-id", type=UUID, required=True, help="记为上传者的用户 id（该租户的在职教师或学校管理员）"
    )
    backfill.add_argument(
        "--include-unlinked-usage",
        action="store_true",
        help="连同文档已被删掉、没有用户的识题 / 分类用量一并补记（它们已无文档可循，需显式要求）",
    )
    backfill.add_argument("--apply", action="store_true", help="实际写库，默认只是 --dry-run 报告")
    backfill.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要写库")

    fingerprints = subparsers.add_parser(
        "backfill-fingerprints",
        help="给 10f 之前入过队的文档补逐页文字指纹（整卷内容查重，docs/rebuild/10f §三）",
    )
    fingerprints.add_argument("--tenant-id", type=UUID, required=True, help="租户 id")
    fingerprints.add_argument("--apply", action="store_true", help="实际写库，默认只是 --dry-run 报告")
    fingerprints.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要写库")

    merge = subparsers.add_parser(
        "backfill-merge",
        help="给 10f 之前入库的题补指纹、建合并组（同一道题只显示一张卡，docs/rebuild/10f §四）",
    )
    merge.add_argument("--tenant-id", type=UUID, required=True, help="租户 id")
    merge.add_argument(
        "--rebuild",
        action="store_true",
        help="先解散全部合并组、清空已存指纹再重建（题目指纹版本升级后用；保留拆开标记与教师指定的主版本）",
    )
    merge.add_argument("--apply", action="store_true", help="实际写库，默认只演练（跑完即回滚）")
    merge.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要写库")

    purge = subparsers.add_parser(
        "purge-tenants", help="真删软删除超过 90 天的租户（阶段 14 B1，默认演练）"
    )
    purge.add_argument("--apply", action="store_true", help="实际删除，默认只演练")
    purge.add_argument("--yes", action="store_true", help="配合 --apply，确认真的要删")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "seed-demo":
        casdoor_ids = {
            role.flag_name: value
            for role in DEMO_ROLES
            if (value := getattr(args, role.flag_name.replace("-", "_") + "_casdoor_id"))
        }
        return asyncio.run(_run_seed_demo(casdoor_ids))

    if args.command == "seed-tag-catalog":
        return asyncio.run(_run_seed_tag_catalog())

    if args.command == "seed-paper-presets":
        return asyncio.run(_run_seed_paper_presets())

    if args.command == "reclassify":
        return asyncio.run(_run_reclassify(args.document_id))

    if args.command == "gc-objects":
        if args.apply and not args.yes:
            print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
            return 2
        return asyncio.run(
            _run_gc_objects(
                args.bucket,
                grace_hours=args.grace_hours,
                max_delete=args.max_delete,
                apply_changes=args.apply,
            )
        )

    if args.command == "reprice":
        if args.apply and not args.yes:
            print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
            return 2
        return asyncio.run(
            _run_reprice(
                args.profile_id,
                from_date=args.from_date,
                to_date=args.to_date,
                max_rows=args.max_rows,
                apply_changes=args.apply,
            )
        )

    if args.command == "backfill-creator":
        if args.apply and not args.yes:
            print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
            return 2
        return asyncio.run(
            _run_backfill_creator(
                args.tenant_id,
                args.user_id,
                include_unlinked_usage=args.include_unlinked_usage,
                apply_changes=args.apply,
            )
        )

    if args.command == "backfill-fingerprints":
        if args.apply and not args.yes:
            print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
            return 2
        return asyncio.run(_run_backfill_fingerprints(args.tenant_id, apply_changes=args.apply))

    if args.command == "backfill-merge":
        if args.apply and not args.yes:
            print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
            return 2
        return asyncio.run(
            _run_backfill_merge(args.tenant_id, rebuild=args.rebuild, apply_changes=args.apply)
        )

    if args.command == "purge-tenants":
        if args.apply and not args.yes:
            print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
            return 2
        return asyncio.run(_run_purge_tenants(apply_changes=args.apply))

    if args.command != "repair":
        parser.print_help()
        return 2

    if args.list:
        return asyncio.run(_run_list())

    if args.apply and not args.yes:
        print("--apply 必须配合 --yes 一起传，防止手滑。", file=sys.stderr)
        return 2

    return asyncio.run(_run_check(args.only, apply_changes=args.apply))


if __name__ == "__main__":
    raise SystemExit(main())
