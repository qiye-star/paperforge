"""``POST /question-folders`` 根级并发去重（docs/rebuild/11 Task 6，brief「integration」一节）。

api 测试跑在共享单连接的内存 SQLite 上（``StaticPool``），两个协程只会被物理串行化——真正的
多连接并发只能在这里用真实 PostgreSQL 验证（同 ``test_document_dedup_race.py`` 的理由）。

## 裁定：非根锁父文件夹行，根级用按租户的 PostgreSQL 咨询锁

brief 给了两种机制，本任务**都实现了**（``FolderRepository.lock_for_write``），但只在这里测
**根级**这一支：

- 非根创建/改名移动：锁父文件夹行本身（``SELECT ... FOR UPDATE``）。这条子句 SQLite 编译时
  静默丢弃（不报错、就是不加锁，已实测），真实 PostgreSQL 才会真的用行锁把同一位置的并发写入
  串行化——语义与 ``test_document_dedup_race.py`` 里已经验证过的 ``.with_for_update()`` 完全
  一致，不再重复搭一套多连接装置。api 测试（``tests/api/test_question_folders.py``）已经用
  真实 HTTP 请求走过这条路径的功能正确性（重名 409、大小写不敏感等），只是缺一条真锁。
- 根级：没有父文件夹行可锁，改用
  ``pg_advisory_xact_lock(hashtextextended('question_folders:' || tenant_id, 0))``（64 位
  哈希 + 独立命名空间，与 ``jianti_adapters.queue.lease`` 按租户串行化时的取舍同口径，
  避免撞上队列自己的锁键空间），只在 PostgreSQL 方言下执行——这是唯一一段**离开真实
  PostgreSQL 就完全测不出锁生没生效**的代码（SQLite 下这个分支直接跳过），所以本文件把
  并发装置全部花在它身上。

## 会合点

``asyncio.Barrier`` 逼两条协程在同一时刻真正调用 ``create_question_folder``（进而调用
``lock_for_write``）——不加会合点的话，两个协程"很可能"重叠，但也可能被调度成先后执行，
断言会因为压根没制造出重叠而变得空洞（``test_document_dedup_race.py`` 模块 docstring 记的
同一个教训）。
"""

from __future__ import annotations

import asyncio
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.db.models.bank import QuestionFolder
from jianti_api.routers.question_folders import QuestionFolderCreateRequest, create_question_folder
from jianti_core.errors import DuplicateNameError
from jianti_core.types import Role, TenantContext
from tests.integration.conftest import CommittedTenantFactory


async def test_concurrent_root_creates_with_same_name_yield_exactly_one_row(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    """两个独立连接同时在根目录建同名文件夹：恰好一个成功、另一个 ``DuplicateNameError``

    （对应 HTTP 409 ``duplicate_name``），``question_folders`` 里最终恰好一行——不是「两个都
    成功」的已知限制（brief 允许把「都成功」记为已知限制，但本实现选择了真锁，这条测试就是
    钉住「确实生效」而不是自我豁免）。
    """
    tenant = await committed_tenant.tenant()
    payload = QuestionFolderCreateRequest(name="并发根文件夹")
    barrier = asyncio.Barrier(2)

    async def _create() -> Any:
        ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=None)
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            await barrier.wait()
            try:
                result = await create_question_folder(payload, ctx, session)
            except BaseException as exc:
                await session.rollback()
                return exc
            await session.commit()
            return result

    first, second = await asyncio.gather(_create(), _create())

    outcomes = [first, second]
    successes = [o for o in outcomes if not isinstance(o, BaseException)]
    failures = [o for o in outcomes if isinstance(o, BaseException)]
    assert len(successes) == 1, f"应恰好一个成功，实际：{outcomes!r}"
    assert len(failures) == 1, f"应恰好一个失败，实际：{outcomes!r}"
    assert isinstance(failures[0], DuplicateNameError), f"失败原因应是重名，实际：{failures[0]!r}"

    async with AsyncSession(committed_engine) as session:
        rows = (
            await session.execute(
                select(QuestionFolder).where(
                    QuestionFolder.tenant_id == tenant.id,
                    QuestionFolder.parent_id.is_(None),
                    QuestionFolder.name == "并发根文件夹",
                )
            )
        ).scalars().all()
    assert len(rows) == 1, f"并发双发插入了 {len(rows)} 行，去重失败"
    assert rows[0].id == successes[0].id
