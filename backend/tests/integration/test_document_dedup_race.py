"""``POST /documents`` 去重竞态的覆盖：部分唯一索引的真身 + 并发双发的端到端行为。

## 为什么这组测试在 tests/integration，而不是 tests/api

api 测试跑在内存 SQLite 上，而 ``ix_documents_tenant_id_checksum`` 是
``postgresql_where`` 声明的**部分**唯一索引——SQLAlchemy 编译到 SQLite 时会丢掉 WHERE
子句，把它降级成一个无条件的唯一索引；``tests/api/conftest.py`` 因此干脆把这条索引从
测试用的 Table 对象上摘掉（``_SQLITE_INCOMPATIBLE_INDEXES``）。后果是 SQLite 下的
``POST /documents`` **永远不会**触发这条约束。在那里写"并发双发只建一行"的测试会得到
一个假绿的结论：两个请求会被单连接串行化，第二个请求的查重直接命中第一个已提交的行、
返回 ``dedup: true``，断言照样通过——但它证明的是"SQLite 里两次**串行**调用能去重"，
不是"并发竞态被唯一约束兜住"。brief 明确禁止这种假绿测试（「不要留下一个断言不到行为
的假并发测试，也不要为了让测试通过而弱化断言」），所以并发路径只在真实 Postgres 上覆盖。

## 两个测试各自证明什么

1. ``test_*`` 前缀的前三个：在真实 Postgres 上直接打这条索引，钉死它的**部分**语义——
   两条活动行冲突、``failed`` 行不参与唯一性（可与活动行共存、也可多条 failed 共存）。
   这一层不依赖任何并发基础设施，顺带证明模型与迁移建出来的确实是
   ``UNIQUE ... WHERE (status <> 'failed')``，而不是一条普通唯一索引。
2. ``test_concurrent_identical_creates_*``：端到端。两个独立的 ``AsyncSession``
   （``committed_engine`` 的 ``NullPool`` 保证各拿一条物理连接）同时调用**真实的**
   ``create_document``，用一个会合点（``asyncio.Event`` + 计数）把两次查重都卡在 INSERT
   之前——强制复现"两个请求都读到不存在、都走到 INSERT"的竞态窗口。断言：只新增一行、两个
   响应一个 ``dedup=False`` 一个 ``dedup=True``、``document_id`` 相同。

那个会合点是这份测试的关键：不加它，两个协程只是"很可能"重叠，断言可能因为压根没制造出
重叠而变得空洞——那正是 ``test_claim_concurrency.py`` 的模块 docstring 里记着的同一个教训
（「一个测不出任何东西却永远通过的测试比没有测试更糟」）。会合只作用于**最初的两次查重**：
``create_document`` 在 ``IntegrityError`` 之后还会再查一次库（回查既有行），那次绝不能再等
——``asyncio.Barrier`` 释放后会重置、落单的 wait 会死锁，这也是本文件用 Event + 计数而不是
``Barrier`` 的原因。
"""
from __future__ import annotations

import asyncio

import pytest
from sqlalchemy import func, insert, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models import Document, User
from jianti_api.routers import documents as documents_router
from jianti_api.routers.documents import DocumentCreateRequest, DocumentCreateResult
from jianti_core.types import Role, TenantContext
from tests.integration._helpers import assert_violates

_DEDUP_INDEX = "ix_documents_tenant_id_checksum"


# ── 1. 索引本身的部分唯一语义（真实 Postgres，无并发基础设施） ──────────────


async def test_partial_unique_blocks_second_active_row(seed) -> None:
    """同一租户两条活动（``status <> 'failed'``）同 checksum 行 → 撞这条唯一索引。"""
    tenant = await seed.tenant()
    owner = await seed.user()
    await seed.document(tenant.id, checksum="a" * 64, status="uploading", created_by=owner.id)

    dup = insert(Document).values(
        tenant_id=tenant.id,
        name="重复的卷子",
        mime_type="application/pdf",
        page_count=1,
        checksum="a" * 64,
        status="uploading",
        created_by=owner.id,
    )
    await assert_violates(seed.session, dup, constraint=_DEDUP_INDEX)


async def test_partial_unique_is_per_uploader(seed) -> None:
    """迁移 0022（终审 C1）：同校两位老师各传一次同一份 PDF 可以并存——唯一性按上传者。"""
    tenant = await seed.tenant()
    first, second = await seed.user(), await seed.user()
    await seed.document(tenant.id, checksum="f" * 64, status="uploading", created_by=first.id)
    # 不 assert_violates：这一条必须**成功**。
    await seed.document(tenant.id, checksum="f" * 64, status="uploading", created_by=second.id)

    count = (
        await seed.session.execute(
            select(func.count()).select_from(Document).where(Document.checksum == "f" * 64)
        )
    ).scalar_one()
    assert count == 2


async def test_partial_unique_ignores_failed_rows(seed) -> None:
    """``failed`` 行被 ``WHERE status <> 'failed'`` 排除在唯一性之外——同 checksum 的活动行

    可以再建（就是"重传"那条业务规则：坏掉的尝试不该让同一份 PDF 永远传不进来）。
    """
    tenant = await seed.tenant()
    await seed.document(tenant.id, checksum="b" * 64, status="failed")

    # 不 assert_violates：这一条必须**成功**，插不进去才是 bug。
    await seed.document(tenant.id, checksum="b" * 64, status="uploading")

    count = (
        await seed.session.execute(
            select(func.count()).select_from(Document).where(Document.checksum == "b" * 64)
        )
    ).scalar_one()
    assert count == 2


async def test_partial_unique_allows_multiple_failed_rows(seed) -> None:
    """两条同 checksum 的 ``failed`` 行可以共存——谓词把整个失败子集排除在唯一性之外。"""
    tenant = await seed.tenant()
    await seed.document(tenant.id, checksum="c" * 64, status="failed")
    await seed.document(tenant.id, checksum="c" * 64, status="failed")

    count = (
        await seed.session.execute(
            select(func.count()).select_from(Document).where(Document.checksum == "c" * 64)
        )
    ).scalar_one()
    assert count == 2


# ── 2. 并发双发的端到端行为（真实多连接） ──────────────────────────────────


async def test_concurrent_identical_creates_yield_one_row_one_dedup(
    committed_engine, committed_tenant, monkeypatch: pytest.MonkeyPatch
) -> None:
    """两个独立连接同时 ``create_document`` 同一 checksum：只落一行，一个 dedup:false

    一个 dedup:true、``document_id`` 相同。用一次会合强制两次查重都完成之后才允许任何一方
    INSERT（即真实竞态窗口）。
    """
    tenant = await committed_tenant.tenant()
    # 唯一性按上传者（迁移 0022）：两次请求来自同一位老师。
    async with AsyncSession(committed_engine, expire_on_commit=False) as session, session.begin():
        uploader = User(
            casdoor_id=f"u-race-{tenant.id.hex[:12]}",
            email="race@example.com",
            display_name="并发上传者",
            pool="biz",
            status="active",
        )
        session.add(uploader)
    committed_tenant._user_ids.append(uploader.id)
    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=uploader.id)
    payload = DocumentCreateRequest(name="并发同卷", page_count=3, checksum="d" * 64)

    real_precheck = documents_router._find_non_failed_by_checksum

    #: 只会合**最初的两次查重**（分属两个协程），让它们都在任何 INSERT 之前完成——这就是
    #: 真实竞态窗口。except 分支里的回查是同一次 ``create_document`` 的第 3 次调用，绝不能
    #: 再等：``asyncio.Barrier`` 释放之后会重置回 0 方，落单的 wait 直接死锁（这份测试第一版
    #: 就是那么挂住的）。用一个计数 + Event 把回查排除在会合之外。
    #: ``wait_for`` 的超时是纯保险丝——会合本身是进程内的、不碰数据库，10 秒绰绰有余；
    #: 真超时说明测试装置坏了，让它大声失败，而不是把 CI 挂死。
    rendezvous = asyncio.Event()
    initial_prechecks = 0
    initial_lock = asyncio.Lock()

    async def _precheck_then_rendezvous(session, tenant_id, checksum, created_by):
        """真实查重 + 一次会合。**不改变查询结果**，只保证两个协程的初次查重都先于 INSERT

        完成——否则协程可能先后执行、根本没制造出重叠，断言就空洞了。
        """
        nonlocal initial_prechecks
        found = await real_precheck(session, tenant_id, checksum, created_by)
        async with initial_lock:
            initial_prechecks += 1
            is_initial = initial_prechecks <= 2
            if initial_prechecks == 2:
                rendezvous.set()
        if is_initial:
            await asyncio.wait_for(rendezvous.wait(), timeout=10)
        return found

    monkeypatch.setattr(
        documents_router, "_find_non_failed_by_checksum", _precheck_then_rendezvous
    )

    async def _create() -> DocumentCreateResult:
        async with AsyncSession(committed_engine, expire_on_commit=False) as session:
            result = await documents_router.create_document(payload, ctx, session)
            await session.commit()  # 等价于 get_session 依赖 yield 之后的 commit
            return result

    first, second = await asyncio.gather(_create(), _create())

    assert sorted(r.dedup for r in (first, second)) == [False, True], (
        "并发双发没有产生恰好一个 dedup 命中——唯一约束没有把竞态窗口兜住"
    )
    assert first.document_id == second.document_id, "两个响应必须指向同一份文档"

    async with AsyncSession(committed_engine) as session:
        rows = (
            await session.execute(
                select(Document).where(
                    Document.tenant_id == tenant.id, Document.checksum == "d" * 64
                )
            )
        ).scalars().all()
    assert len(rows) == 1, f"并发双发插入了 {len(rows)} 行，去重失败"
    assert rows[0].id == first.document_id
