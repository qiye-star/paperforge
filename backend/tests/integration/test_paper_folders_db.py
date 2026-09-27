"""``POST /paper-folders`` 根级并发去重 + 非空删除拒绝（docs/plan/12 Task 3，brief「集成测试」一节）。

api 测试跑在共享单连接的内存 SQLite 上（``StaticPool``），两个协程只会被物理串行化——真正的
多连接并发只能在这里用真实 PostgreSQL 验证（同 ``tests/integration/test_question_folders.py``
的理由，结构照抄）。删除有试卷的文件夹被拒这条本身不需要真并发，但 brief 明确要求在这里也测一遍
（覆盖真实 PostgreSQL 上 ``Paper``/``PaperFolder`` 的外键与查询路径，不只是 SQLite 编译出来的近似）。
"""

from __future__ import annotations

import asyncio
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.db.models.papers import Paper, PaperFolder
from jianti_api.paper_folder_schemas import PaperFolderCreateIn
from jianti_api.routers.paper_folders import create_paper_folder, delete_paper_folder
from jianti_core.errors import DuplicateNameError, FolderNotEmptyError
from jianti_core.types import Role, TenantContext
from tests.integration.conftest import CommittedTenantFactory


async def test_concurrent_root_creates_with_same_name_yield_exactly_one_row(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    """两个独立连接同时在根目录建同名卷库文件夹：恰好一个成功、另一个 ``DuplicateNameError``

    （对应 HTTP 409 ``duplicate_name``），``paper_folders`` 里最终恰好一行。
    """
    tenant = await committed_tenant.tenant()
    payload = PaperFolderCreateIn(name="并发根文件夹")
    barrier = asyncio.Barrier(2)

    async def _create() -> Any:
        ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=None)
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            await barrier.wait()
            try:
                result = await create_paper_folder(payload, ctx, session)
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
                select(PaperFolder).where(
                    PaperFolder.tenant_id == tenant.id,
                    PaperFolder.parent_id.is_(None),
                    PaperFolder.name == "并发根文件夹",
                )
            )
        ).scalars().all()
    assert len(rows) == 1, f"并发双发插入了 {len(rows)} 行，去重失败"
    assert rows[0].id == successes[0].id


async def test_delete_folder_with_paper_is_rejected(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    """有试卷指向它的卷库文件夹不能删——真实 PostgreSQL 上验证

    ``FolderRepository.has_children_or_papers`` 的查询路径（不只是 SQLite 近似）。
    """
    tenant = await committed_tenant.tenant()
    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=None)

    async with AsyncSession(committed_engine, expire_on_commit=False) as session:
        folder = await create_paper_folder(PaperFolderCreateIn(name="占用中的卷库"), ctx, session)
        await session.commit()

    async with AsyncSession(committed_engine, expire_on_commit=False) as session:
        session.add(
            Paper(
                tenant_id=tenant.id,
                folder_id=folder.id,
                title="占位试卷",
                subtitle=None,
                settings={},
            )
        )
        await session.commit()

    async with AsyncSession(committed_engine, expire_on_commit=False) as session:
        try:
            await delete_paper_folder(folder.id, ctx, session)
        except FolderNotEmptyError:
            pass
        else:
            raise AssertionError("应拒绝删除非空的卷库文件夹")
        await session.rollback()

    async with AsyncSession(committed_engine) as session:
        assert await session.get(PaperFolder, folder.id) is not None
