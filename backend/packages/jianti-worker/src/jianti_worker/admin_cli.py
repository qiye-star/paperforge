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
"""

from __future__ import annotations

import argparse
import asyncio
import sys

from jianti_adapters.admin.gc_objects import apply_gc_plan, build_gc_plan
from jianti_adapters.admin.repairs import REGISTRY, Repair
from jianti_adapters.admin.seed_demo import (
    DEMO_ROLES,
    TENANT_HOME_NAME,
    ensure_demo_account,
    ensure_demo_tenants,
)
from jianti_adapters.db.session import session_scope
from jianti_adapters.storage.factory import get_storage
from jianti_core.config import settings
from jianti_domains.storage_keys import UPLOAD_GRACE_HOURS, Bucket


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
        seeded = 0
        for role in DEMO_ROLES:
            casdoor_id = casdoor_ids.get(role.flag_name)
            if not casdoor_id:
                print(f"[跳过] {role.flag_name}：未传 {_seed_demo_flag(role.flag_name)}")
                continue
            user = await ensure_demo_account(session, role, casdoor_id, home_tenant)
            membership = f"member of {home_tenant.name}" if role.membership_role else "no tenant (ops)"
            print(f"[已同步] {role.flag_name} -> user_id={user.id} pool={role.pool.value} {membership}")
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
