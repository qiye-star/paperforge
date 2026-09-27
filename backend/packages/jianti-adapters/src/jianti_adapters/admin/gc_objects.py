"""对象回收（mark-sweep GC）：docs/rebuild/06 §4.6。

## 为什么是标记清除，不是引用计数

``question_assets.source_key`` 与 ``crop_key`` 是**同一行上的两列**，可能指向同一个对象，
而 ``source_key`` 经常指向**另一张表拥有的**对象（``pages.storage_key``——旧系统
``app/api/extract/route.ts:62`` 的 ``asset.sourceKey = page.storageKey`` 就是这个引用关系）。
引用计数要在三张表、语义相互交叉且不直观的情况下，在今天完全不知道存储层存在的一批写事务里
维护正确；标记清除**不需要改任何写路径**，因此不会跟着业务代码演化而悄悄漂移。

## 归并走查的排序不变式

DB 侧按 ``ORDER BY k COLLATE "C"``（PostgreSQL 的字节序排序规则）、存储侧
``list_objects()`` 按 S3 ``ListObjectsV2`` 保证的 UTF-8 字节序、Python 侧 ``str`` 比较是
码点序——三者对纯 ASCII 字符串（06 的 key 语法只产出 ASCII，见 ``jianti_domains.
storage_keys``）完全一致，``_merge_orphans`` 的双游标算法才站得住。**不加 ``COLLATE "C"``
Postgres 会用库的默认排序规则，归并会静默错配**——这是最容易被后来者删掉的一行。

## 安全栏

1. **引用集为空但桶里确实有对象 → 硬中止**，不生成任何删除计划。这是"连错了库"/
   "迁移没跑"的确切信号，也是唯一一种会把整个桶清空的失败模式。
2. **晚于宽限期的对象一律跳过**——不只是为了未确认上传：浏览器 POST 成功到确认写库
   之间的窗口，在每一次正常上传里都会短暂经过，不是异常状态。
3. 孤儿数超过 ``max_delete`` → 中止，安全起见不生成"半个"计划。
4. ``jianti-public`` 桶本阶段直接拒绝——没有任何东西定义过"什么引用着公共题库对象"，
   在引用集不完整的前提下对它跑 GC 是这个模块能做的最高风险操作，留给 14 阶段。
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import NamedTuple

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_core.time import now
from jianti_domains.ports import ObjectStat, StoragePort
from jianti_domains.storage_keys import UPLOAD_GRACE_HOURS, Bucket


class KeySource(NamedTuple):
    table_name: str
    column_name: str
    is_array: bool


#: 全库唯一定义处——遍历全部 40 张表人工核对出的完整清单，``tests/unit/
#: test_storage_key_columns.py`` 强制它与 ``Base.metadata`` 里所有 ``_key``/``_keys``
#: 结尾的列保持穷举同步：新加一列忘了归类，那条测试会红。
REFERENCED_KEY_SOURCES: tuple[KeySource, ...] = (
    KeySource("documents", "original_key", False),
    KeySource("pages", "storage_key", False),
    KeySource("question_assets", "source_key", False),
    KeySource("question_assets", "crop_key", False),  # generated/ 前缀也写在这一列
    KeySource("material_assets", "storage_key", False),  # 10e：共用材料的图（crops/ 前缀）
    KeySource("submission_answers", "image_keys", True),
)

#: 名字以 ``_key``/``_keys`` 结尾但**不是**对象存储引用的列——按名字模式扫描的天真实现
#: 会把它们当成 key 从而在 GC 时误删活对象。
NON_STORAGE_KEY_COLUMNS: frozenset[str] = frozenset(
    {
        "question_assets.option_key",  # 'A'/'B'/'C'/'D' 选项字母
        "variation_runs.idempotency_key",
        "extraction_runs.idempotency_key",
        "grading_runs.idempotency_key",
        "submission_answers.choice_keys",  # 学生勾选的选项字母，不是存储 key
        "paper_templates.preset_key",  # 排版预设名
        "document_images.image_key",  # 10e：路径 A 的页内图片 id（pdf.js 对象名），不是存储 key
        "documents.name_key",  # 10f：同名拦截用的文件名比对键
    }
)


def _referenced_keys_query() -> str:
    # 列名/表名全部来自上面 REFERENCED_KEY_SOURCES 这个模块级常量元组，不是外部输入——
    # 这里拼字符串不是注入面，下面两处 S608 都是假阳性。
    parts: list[str] = []
    for source in REFERENCED_KEY_SOURCES:
        column_expr = f"unnest({source.column_name})" if source.is_array else source.column_name
        parts.append(
            f"SELECT {column_expr} AS k FROM {source.table_name} "  # noqa: S608
            f"WHERE {source.column_name} IS NOT NULL"
        )
    union = " UNION ALL ".join(parts)
    return f'SELECT k FROM ({union}) s WHERE k LIKE :prefix ORDER BY k COLLATE "C"'  # noqa: S608


async def _stream_referenced_keys(session: AsyncSession, prefix: str) -> AsyncIterator[str]:
    """**刻意不走任何租户作用域仓储**——这是全系统唯一一处必须看见全部租户的查询：

    只扫一个租户的引用集，会把其他租户仍在用的对象全部判成孤儿删掉。
    """
    result = await session.stream_scalars(text(_referenced_keys_query()), {"prefix": f"{prefix}%"})
    async for key in result:
        if key is not None:
            yield key


async def _merge_orphans(
    referenced: AsyncIterator[str], objects: AsyncIterator[ObjectStat]
) -> AsyncIterator[ObjectStat]:
    """双游标归并：两侧必须都按升序排列（模块文档字符串里的排序不变式）。

    ``objects`` 中任何一个 key 不出现在 ``referenced`` 里，就是孤儿——这条判断本身
    不管宽限期，宽限期过滤在调用方按 ``last_modified`` 单独做。
    """
    ref_iter = referenced.__aiter__()
    try:
        current_ref: str | None = await ref_iter.__anext__()
    except StopAsyncIteration:
        current_ref = None

    async for obj in objects:
        while current_ref is not None and current_ref < obj.key:
            try:
                current_ref = await ref_iter.__anext__()
            except StopAsyncIteration:
                current_ref = None
        if current_ref == obj.key:
            continue
        yield obj


@dataclass(frozen=True, slots=True)
class GcPlan:
    bucket: Bucket
    scanned: int
    referenced: int
    orphans: list[ObjectStat]
    skipped_young: int
    #: 非 None 时整个计划被判定不安全，``apply_gc_plan`` 拒绝执行；``orphans`` 此时保证为空。
    aborted_reason: str | None


async def plan_from_streams(
    *,
    referenced: AsyncIterator[str],
    objects: AsyncIterator[ObjectStat],
    bucket: Bucket,
    grace_hours: int = UPLOAD_GRACE_HOURS,
    clock: Callable[[], datetime] = now,
    max_delete: int = 1000,
) -> GcPlan:
    """归并走查 + 安全栏的纯逻辑部分，接受两个已经就绪的异步流——不知道数据来自真实

    session/MinIO 还是测试里手搓的桩生成器。``build_gc_plan`` 只是把真实的
    ``_stream_referenced_keys``/``storage.list_objects()`` 接进来的薄封装。
    """
    referenced_count = 0

    async def _counting_referenced() -> AsyncIterator[str]:
        nonlocal referenced_count
        async for key in referenced:
            referenced_count += 1
            yield key

    scanned = 0

    async def _counting_objects() -> AsyncIterator[ObjectStat]:
        nonlocal scanned
        async for obj in objects:
            scanned += 1
            yield obj

    cutoff = clock() - timedelta(hours=grace_hours)
    skipped_young = 0
    orphans: list[ObjectStat] = []
    aborted_reason: str | None = None

    async for orphan in _merge_orphans(_counting_referenced(), _counting_objects()):
        if orphan.last_modified > cutoff:
            skipped_young += 1
            continue
        orphans.append(orphan)
        if len(orphans) > max_delete:
            aborted_reason = f"孤儿数超过 max_delete={max_delete}，安全起见中止，未生成完整计划"
            break

    if aborted_reason is None and referenced_count == 0 and scanned > 0:
        aborted_reason = "引用集为空但桶里确实有对象——像是连错了库或迁移没跑，安全起见拒绝生成删除计划"

    # GcPlan.aborted_reason 的文档承诺"非 None 时 orphans 保证为空"——不管是哪条安全栏
    # 触发的中止，这里统一清空，不能只在某一条分支里记得做。
    if aborted_reason is not None:
        orphans = []

    return GcPlan(
        bucket=bucket,
        scanned=scanned,
        referenced=referenced_count,
        orphans=orphans,
        skipped_young=skipped_young,
        aborted_reason=aborted_reason,
    )


async def build_gc_plan(
    session: AsyncSession,
    storage: StoragePort,
    *,
    bucket: Bucket,
    prefix: str = "",
    grace_hours: int = UPLOAD_GRACE_HOURS,
    clock: Callable[[], datetime] = now,
    max_delete: int = 1000,
) -> GcPlan:
    if bucket is Bucket.PUBLIC:
        return GcPlan(
            bucket=bucket,
            scanned=0,
            referenced=0,
            orphans=[],
            skipped_young=0,
            aborted_reason="jianti-public 桶本阶段不支持 GC——没有任何东西定义过引用集，见 14 阶段",
        )
    return await plan_from_streams(
        referenced=_stream_referenced_keys(session, prefix),
        objects=storage.list_objects(bucket=bucket, prefix=prefix),
        bucket=bucket,
        grace_hours=grace_hours,
        clock=clock,
        max_delete=max_delete,
    )


async def apply_gc_plan(storage: StoragePort, plan: GcPlan, *, max_delete: int = 1000) -> int:
    """执行删除，返回实际删除成功的对象数。计划被判定不安全、或调用方传的

    ``max_delete`` 比计划生成时更严格，都拒绝执行——``ValueError`` 而不是静默截断，
    这类拒绝应该让运维命令直接失败退出，不是悄悄少删几个。
    """
    if plan.aborted_reason is not None:
        raise ValueError(f"计划已中止，拒绝执行删除：{plan.aborted_reason}")
    if len(plan.orphans) > max_delete:
        raise ValueError(f"孤儿数 {len(plan.orphans)} 超过 max_delete={max_delete}，拒绝执行")

    keys = [obj.key for obj in plan.orphans]
    if not keys:
        return 0
    failures = await storage.delete_many(keys, bucket=plan.bucket)
    return len(keys) - len(failures)
