"""真实多连接并发领取测试：``backend/tests/CLAUDE.md`` 点名"必须存在但当前缺失"的

那一份。stage 08 T11。

Task 10 的 reviewer 已经用一套"独立 ``AsyncEngine`` + ``NullPool`` + ``asyncio.gather``
跨真正不同连接"的写法手动验证过 ``claim_job`` 的咨询锁容量控制在真实竞争下成立，验证完
就地清理、没有提交。本文件把那套验证固化成一份永久、可重复运行的测试资产，用
``committed_engine``/``committed_tenant`` 两个新 fixture（见 conftest.py）驱动。

## 为什么拆成两个测试，而不是一个"N 个 worker 轮流抢同一份文档"的循环

最初按 docs/rebuild/08 task brief 给的伪码写过一版："5 个 worker 用同一个 ``asyncio.
Barrier`` 逐輪抢同一个 ``docs[k]``"。经验证（临时删掉 ``lease.py`` 的
``pg_advisory_xact_lock`` 语句、连跑 5 次）那一版即使咨询锁完全失效也每次稳定通过——
原因是每一轮里全部 worker 目标的是**同一行**，PostgreSQL 的行级锁天然会把并发 UPDATE
串行化（后到者的 ``UPDATE ... WHERE document_id = X AND status = 'queued'`` 在拿到锁后
会重新求值 WHERE 子句，看见 ``status`` 已经不是 ``queued`` 就自然 0 行——这条保证不需要
咨询锁，单纯是 Postgres 对同一行 UPDATE 的标准语义）。咨询锁真正防的是**不同行**的竞争：
两个事务同时申领**同一租户下两份不同的** ``queued`` 文档，各自用自己的 MVCC 快照独立算出
"还有容量"，若没有咨询锁把这个判断串行化，两个都会读到旧的 active_count 然后双双成功，
容量上限被击穿。"一个测不出任何东西却永远通过的测试比没有测试更糟"（brief 原话）——
所以这里把两种竞争拆成两个各自有意义的测试，而不是写一个看似覆盖两者、实际两者都测不出的。

## 为什么两个测试都不能用 ``db_session``

``db_session`` 把整个测试包在一条连接的一个外层事务 + SAVEPOINT 里。PostgreSQL 的行锁与
咨询锁都是"连接级"概念，同一条连接上的第二次加锁请求既不会等待也不会冲突（它自己已经
持有那把锁），而且同一条连接上并发发起的多个 ``execute()`` 在 DB-API 层面本来就不可能
真正同时在库里跑（一条连接一次只能有一条语句在途）。用 ``db_session`` 跑这两个测试，
五次 ``claim_job`` 调用会退化成完全顺序执行，``test_capacity_race`` 的容量断言与
``test_duplicate_claim`` 的去重断言都会变得空洞——就算把 ``claim_job`` 里的咨询锁和行锁
判断整个删掉，用 ``db_session`` 跑也不会露出任何破绽。``committed_engine`` 用
``NullPool`` 强制每个 ``AsyncSession`` 拿一条独立物理连接，五个 worker 才是数据库眼里
真正的五个并发客户端。
"""

from __future__ import annotations

import asyncio
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.queue.lease import claim_job
from jianti_core.time import now


async def test_concurrent_claims_respect_tenant_capacity(committed_engine, committed_tenant) -> None:
    """5 个 worker、各自独立连接，在同一时刻并发申领**同一租户下五份不同的** ``queued``

    文档，租户并发上限 3。这是唯一需要咨询锁的场景：五个事务分别锁住五份**不同**的行，
    彼此之间没有任何行级锁关系，"这个租户还有多少并发余量"这个判断如果不被
    ``pg_advisory_xact_lock`` 按租户串行化，五个事务会各自用自己开始时的 MVCC 快照读到
    ``active_count=0``，都算出 ``headroom=3>0`` 然后全部成功，容量上限形同虚设——用
    ``asyncio.Barrier`` 强制五个事务真正同时发起，不加屏障的话协程可能先后执行，容量
    断言会因为压根没有制造出重叠而变得空洞。
    """
    tenant = await committed_tenant.tenant(extraction_concurrency=3)
    docs = [await committed_tenant.queued_job(tenant) for _ in range(5)]
    barrier = asyncio.Barrier(5)

    async def worker(worker_index: int) -> UUID | None:
        async with AsyncSession(committed_engine) as session, session.begin():
            await barrier.wait()
            row = await claim_job(session, docs[worker_index], worker_id=f"w{worker_index}", now=now())
        return row.document_id if row is not None else None

    results = await asyncio.gather(*(worker(i) for i in range(5)))
    claimed = [document_id for document_id in results if document_id is not None]

    assert len(claimed) == len(set(claimed)), (
        "same document claimed twice -- should be structurally impossible here"
    )
    assert len(claimed) == 3, (
        "over- or under-claimed relative to tenant capacity -- advisory lock not serializing"
    )


async def test_concurrent_claims_on_same_document_never_duplicate(committed_engine, committed_tenant) -> None:
    """5 个 worker、各自独立连接，在同一时刻并发申领**同一份** ``queued`` 文档（租户并发

    上限给够，容量不是这里的限制因素）。验证的是行级 UPDATE 本身的原子性——多个连接真的
    同时对同一行发起 ``UPDATE ... WHERE status = 'queued'`` 时，PostgreSQL 保证只有一个
    能把它改成 ``processing``，其余因为等锁之后重新求值 WHERE 子句而看见 0 行。
    """
    tenant = await committed_tenant.tenant(extraction_concurrency=5)
    doc = await committed_tenant.queued_job(tenant)
    barrier = asyncio.Barrier(5)

    async def worker(worker_index: int) -> UUID | None:
        async with AsyncSession(committed_engine) as session, session.begin():
            await barrier.wait()
            row = await claim_job(session, doc, worker_id=f"w{worker_index}", now=now())
        return row.document_id if row is not None else None

    results = await asyncio.gather(*(worker(i) for i in range(5)))
    claimed = [document_id for document_id in results if document_id is not None]

    assert claimed == [doc], "exactly one of the five concurrent claimants should have won the row"
