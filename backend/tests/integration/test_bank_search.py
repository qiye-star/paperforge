"""题库检索仓储与原题快照在真实 PostgreSQL 上（docs/rebuild/11 Task 7）。

api 测试跑的是内存 SQLite；这几件事的方言差异只能在这里验：

- 自然序 ``length(number), number``：旧 ``CAST(number AS INTEGER)`` 在 PostgreSQL 遇到 ``"1-1"`` 直接报错；
- ``ILIKE ... ESCAPE '\\'``：检索词里的 ``%``/``_`` 当字面量；
- ``NULLIF(x, '')`` 同时出现在 SELECT 与 GROUP BY 里（空串内联、不走绑定参数——否则 PostgreSQL
  把两处当成不同的表达式）；
- ``load_variation_source(lock=True)`` 真的发 ``FOR UPDATE``，且总是重读库里的值（``populate_existing``）。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession

from jianti_adapters.bank.search_repository import (
    BankQuery,
    BankScope,
    bank_stats,
    scope_facets,
    scope_sources,
    scope_tag_names,
    search_cards,
)
from jianti_adapters.bank.snapshots import load_variation_source
from jianti_adapters.db.enums import DocumentStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_domains.bank.variation_hash import variation_source_hash
from tests.integration._seed import SeedFactory
from tests.integration.conftest import CommittedTenantFactory

_T0 = datetime(2026, 9, 1, 8, 0, tzinfo=UTC)


async def test_search_orders_numbers_naturally_and_treats_percent_literally(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    # docs/plan/14 A5：私人题只有有效创建者（文档上传者）看得见——检索以上传者身份进行。
    uploader = await seed.user()
    document = await seed.document(
        tenant.id, status="complete", subject="数学", grade="七年级", created_at=_T0, created_by=uploader.id
    )
    section = await seed.section(document)
    numbers = ["10", "1-1", "2", "1"]
    by_number = {
        number: await seed.question(
            document,
            section,
            number,
            status="approved",
            stem=f"第 {number} 题" + (" 含 100%" if number == "2" else ""),
        )
        for number in numbers
    }

    rows, total = await search_cards(
        seed.session, tenant_id=tenant.id, user_id=uploader.id, query=BankQuery(page_size=100)
    )
    assert total == 4
    assert [row.number for row in rows] == ["1", "2", "10", "1-1"]

    hits, _ = await search_cards(
        seed.session, tenant_id=tenant.id, user_id=uploader.id, query=BankQuery(q="%")
    )
    assert [row.id for row in hits] == [by_number["2"].id]
    hits, _ = await search_cards(
        seed.session, tenant_id=tenant.id, user_id=uploader.id, query=BankQuery(q="第 1_")
    )
    assert hits == []  # ``_`` 不是单字符通配


async def test_scope_aggregates_on_postgres(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    uploader = await seed.user()  # docs/plan/14 A5：以上传者身份检索（私人题只有有效创建者看得见）
    multi = await seed.document(
        tenant.id, status="complete", grade="高一", source_region="", created_at=_T0, created_by=uploader.id
    )
    physics = await seed.section(multi, ordinal=1, subject="物理")
    chemistry = await seed.section(multi, ordinal=2, subject="化学")
    p1 = await seed.question(multi, physics, "1", status="approved", stem="匀速直线运动")
    await seed.question(multi, chemistry, "1", status="approved", stem="氧化还原")
    blank = await seed.document(
        tenant.id, status="complete", created_at=_T0 + timedelta(minutes=1), created_by=uploader.id
    )
    await seed.question(blank, await seed.section(blank), "1", status="approved", stem="空白")
    tag = Tag(tenant_id=tenant.id, name="运动学")
    seed.session.add(tag)
    await seed.session.flush()
    seed.session.add(QuestionTag(tenant_id=tenant.id, question_id=p1.id, tag_id=tag.id))
    await seed.session.flush()

    physics_scope = BankScope(subject="物理", stage="high")
    rows, _ = await search_cards(
        seed.session, tenant_id=tenant.id, user_id=uploader.id, query=BankQuery(subject="物理", stage="high")
    )
    assert [row.stem for row in rows] == ["空白", "匀速直线运动"]

    facets = await scope_facets(seed.session, tenant_id=tenant.id, user_id=uploader.id, scope=BankScope())
    assert [(bucket.value, bucket.count) for bucket in facets.grades] == [("高一", 2), (None, 1)]
    assert [(bucket.value, bucket.count) for bucket in facets.regions] == [(None, 3)]  # '' 与 NULL 合并
    assert await scope_tag_names(
        seed.session, tenant_id=tenant.id, user_id=uploader.id, scope=physics_scope
    ) == ["运动学"]
    sources = await scope_sources(seed.session, tenant_id=tenant.id, user_id=uploader.id, scope=physics_scope)
    assert [source.id for source in sources] == [blank.id, multi.id]
    stats = await bank_stats(seed.session, tenant_id=tenant.id, user_id=uploader.id)
    assert (stats.total, stats.approved, stats.with_assets, stats.papers) == (3, 3, 0, 0)


async def test_variation_source_rereads_and_locks(seed: SeedFactory) -> None:
    tenant = await seed.tenant(kind="school")
    document = await seed.document(tenant.id, status="complete", subject="数学", created_at=_T0)
    section = await seed.section(document, subject="物理")
    question = await seed.question(document, section, "1", status="approved", stem="原题干")
    await seed.question_asset(question, crop_key=f"documents/{document.id}/crops/{question.id}/a.jpg")
    await seed.question_asset(question, role="answer", position=1)

    first = await load_variation_source(seed.session, tenant_id=tenant.id, question_id=question.id)
    assert first is not None
    assert first.in_bank is True
    assert first.subject == "物理"
    assert len(first.snapshot.assets) == 2  # 哈希用全部资产
    assert [image.origin for image in first.image_assets] == ["question"]  # 喂模型不含 answer 图

    # 绕过 ORM 改库（模拟别的请求）：identity map 里那份 Question 仍是旧值，快照必须重读。
    await seed.session.execute(
        update(Question)
        .where(Question.id == question.id)
        .values(stem="改过的题干")
        .execution_options(synchronize_session=False)
    )
    locked = await load_variation_source(
        seed.session, tenant_id=tenant.id, question_id=question.id, lock=True
    )
    assert locked is not None
    assert locked.snapshot.stem == "改过的题干"
    assert variation_source_hash(locked.snapshot) != variation_source_hash(first.snapshot)
    assert (
        await load_variation_source(seed.session, tenant_id=(await seed.tenant()).id, question_id=question.id)
        is None
    )


async def test_variation_source_lock_blocks_a_concurrent_for_update_nowait(
    committed_engine: AsyncEngine, committed_tenant: CommittedTenantFactory
) -> None:
    """final-fix Task 2（B-I1）：模块 docstring 声称 ``load_variation_source(lock=True)`` 真发

    ``FOR UPDATE``，但此前只测了 ``populate_existing`` 重读，从未断言过锁本身。这里用两条真正
    独立的物理连接（``committed_engine`` 的 ``NullPool``——``db_session``/``seed`` 那条 SAVEPOINT
    连接看不到另一条连接的行锁，见 conftest 的 ``committed_engine`` docstring）：会话 A 锁住原题
    那一行并保持事务打开，会话 B 对同一行 ``SELECT ... FOR UPDATE NOWAIT`` 必须立刻拿不到锁
    （asyncpg ``LockNotAvailableError``，SQLSTATE 55P03），而不是等待或悄悄拿到。

    RED：临时删掉 ``snapshots.py`` 的 ``.with_for_update()``（不提交）会让这条测试失败——会话 B
    的 ``FOR UPDATE NOWAIT`` 拿到锁、正常返回一行，断言 ``pytest.raises(DBAPIError)`` 落空。
    """
    tenant = await committed_tenant.tenant()
    async with AsyncSession(committed_engine, expire_on_commit=False) as seed_session, seed_session.begin():
        document = Document(
            tenant_id=tenant.id,
            name="锁测试卷",
            mime_type="application/pdf",
            status=DocumentStatus.COMPLETE,
            page_count=1,
        )
        seed_session.add(document)
        await seed_session.flush()
        section = DocumentSection(tenant_id=tenant.id, document_id=document.id, ordinal=1, label="第一节")
        seed_session.add(section)
        await seed_session.flush()
        question = Question(
            tenant_id=tenant.id,
            document_id=document.id,
            section_id=section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="锁测试题干",
            answer="A",
            analysis="",
            page_number=1,
            bbox={"x": 0, "y": 0, "width": 10, "height": 10},
            status=QuestionStatus.APPROVED,
        )
        seed_session.add(question)
        await seed_session.flush()
        question_id = question.id

    locker = AsyncSession(committed_engine, expire_on_commit=False)
    await locker.begin()
    try:
        locked = await load_variation_source(locker, tenant_id=tenant.id, question_id=question_id, lock=True)
        assert locked is not None

        async with AsyncSession(committed_engine) as other, other.begin():
            with pytest.raises(DBAPIError) as exc_info:
                await other.execute(
                    text("SELECT id FROM questions WHERE id = :id FOR UPDATE NOWAIT"),
                    {"id": str(question_id)},
                )
            # ``DBAPIError.orig`` 类型是 ``BaseException | None``——``getattr`` 而不是裸属性访问，
            # 同 ``tests/integration/_helpers.py::assert_violates`` 处理 asyncpg 异常的写法一致。
            assert getattr(exc_info.value.orig, "sqlstate", None) == "55P03"
    finally:
        await locker.rollback()
        await locker.close()
