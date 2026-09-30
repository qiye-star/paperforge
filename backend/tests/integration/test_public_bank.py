"""平台公共题库在真实 PostgreSQL 上（docs/plan/14 D1，决策 E2，裁定 R5）。

``tests/api/test_public_bank.py`` 在内存 SQLite 上验过端点；SQLite 不开外键、部分唯一索引被摘掉，
所以这里钉住：

- 采纳在 PostgreSQL 上的写入（``FOR UPDATE`` 锁源文档、``ORDERED_JSON`` 选项保序、题图对象复制、标签）与幂等；
- ``uq_questions_adopted_from_id`` 挡住同一道源题的第二份公共副本；
- 两个租户的试卷引用**同一道**公共题；被引用的公共题删不掉
  （``paper_items`` / ``assignment_items`` RESTRICT），
  租户的批量删除根本够不到它（404，``can_delete_question`` 对 public 恒否）；
- 下架后新卷不可选、已进卷的保留；运营列表的引用数与来源学校、待采纳池。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import uuid4

import pytest
from sqlalchemy import delete, func, insert, select

from jianti_adapters.bank.public_bank import (
    adopt_question,
    list_public_questions,
    list_school_candidates,
    set_public_visibility,
)
from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models import Assignment, AssignmentItem, PaperItem, Question
from jianti_adapters.db.models.bank import QuestionAsset, QuestionTag, Tag
from jianti_adapters.papers.repository import check_question_availability, write_items
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.routers.questions import BatchDeleteQuestionsRequest, batch_delete_questions
from jianti_core.errors import NotFoundError, PaperQuestionUnavailableError
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.papers.items import ItemSpec
from jianti_domains.storage_keys import Bucket, crop_key
from tests.integration._helpers import assert_violates
from tests.integration._seed import SeedFactory

OPTIONS = [{"key": "B", "content": "乙"}, {"key": "A", "content": "甲"}, {"key": "C", "content": "丙"}]


async def _school_question(seed: SeedFactory, storage: InMemoryStorage) -> tuple[Question, str]:
    school = await seed.tenant(kind="school", name="集成一中")
    uploader = await seed.user(email=f"u-{uuid4().hex[:6]}@example.com")
    document = await seed.document(
        school.id,
        name="集成一中期中卷",
        status="complete",
        subject="数学",
        grade="七年级",
        created_by=uploader.id,
    )
    section = await seed.section(document, ordinal=2, label="选择题")
    question = await seed.question(
        document, section, "7", status="approved", visibility="school", options=OPTIONS, stem="公共题干"
    )
    asset_id = uuid4()
    key = crop_key(document.id, question.id, asset_id)
    await seed.question_asset(question, id=asset_id, crop_key=key)
    await storage.put_bytes(key, b"jpeg", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    tag = Tag(tenant_id=school.id, name="方程")
    seed.session.add(tag)
    await seed.session.flush()
    seed.session.add(QuestionTag(tenant_id=school.id, question_id=question.id, tag_id=tag.id))
    await seed.session.flush()
    return question, key


async def _count(seed: SeedFactory, *where: object) -> int:
    return int(
        (await seed.session.execute(select(func.count()).select_from(Question).where(*where))).scalar_one()  # type: ignore[arg-type]
    )


async def test_adopt_writes_platform_copy_and_is_idempotent(seed: SeedFactory) -> None:
    storage = InMemoryStorage()
    source, _key = await _school_question(seed, storage)

    result = await adopt_question(seed.session, storage, source_question_id=source.id)
    assert result.created is True
    copy = result.question
    assert copy.tenant_id == PLATFORM_TENANT_ID
    assert copy.visibility is QuestionVisibility.PUBLIC
    assert copy.adopted_from_id == source.id
    assert copy.created_by is None
    await seed.session.refresh(copy)
    assert copy.options == OPTIONS  # ORDERED_JSON：键序与数组顺序逐字保留
    assert copy.number == "7"

    [asset] = (
        (await seed.session.execute(select(QuestionAsset).where(QuestionAsset.question_id == copy.id)))
        .scalars()
        .all()
    )
    assert asset.crop_key is not None
    assert await storage.stat(asset.crop_key, bucket=Bucket.PUBLIC) is not None
    tag_names = (
        (
            await seed.session.execute(
                select(Tag.name)
                .join(QuestionTag, QuestionTag.tag_id == Tag.id)
                .where(QuestionTag.question_id == copy.id)
            )
        )
        .scalars()
        .all()
    )
    assert list(tag_names) == ["方程"]

    again = await adopt_question(seed.session, storage, source_question_id=source.id)
    assert (again.created, again.question.id) == (False, copy.id)
    assert await _count(seed, Question.adopted_from_id == source.id) == 1

    # 部分唯一索引：同一道源题不可能有第二份公共副本。
    await assert_violates(
        seed.session,
        insert(Question).values(
            id=uuid4(),
            tenant_id=PLATFORM_TENANT_ID,
            document_id=copy.document_id,
            section_id=copy.section_id,
            number="重复",
            type="single",
            stem="x",
            answer="",
            analysis="",
            answer_status="present",
            page_number=1,
            bbox={},
            status="approved",
            needs_human_review=False,
            confidence=0,
            score=0,
            visibility="public",
            merge_opt_out=False,
            adopted_from_id=source.id,
            created_at=copy.created_at,
            updated_at=copy.updated_at,
        ),
        constraint="uq_questions_adopted_from_id",
    )


async def test_two_tenants_reference_same_public_question_and_it_cannot_be_deleted(seed: SeedFactory) -> None:
    storage = InMemoryStorage()
    source, _key = await _school_question(seed, storage)
    public = (await adopt_question(seed.session, storage, source_question_id=source.id)).question

    tenants = [await seed.tenant(kind="school", name=f"引用校{n}") for n in range(2)]
    papers = []
    for tenant in tenants:
        teacher = await seed.user(email=f"t-{uuid4().hex[:6]}@example.com")
        availability = await check_question_availability(
            seed.session, tenant_id=tenant.id, user_id=teacher.id, question_ids=[public.id], keep=()
        )
        assert availability == {public.id: None}
        paper = await seed.paper(tenant, title="引用卷")
        await write_items(
            seed.session,
            tenant_id=tenant.id,
            paper_id=paper.id,
            items=[ItemSpec(public.id, "objective", Decimal(4))],
        )
        papers.append(paper)
    referenced = (
        (
            await seed.session.execute(
                select(PaperItem.question_id).where(PaperItem.paper_id.in_([p.id for p in papers]))
            )
        )
        .scalars()
        .all()
    )
    assert set(referenced) == {public.id} and len(referenced) == 2

    # 数据库兜底：被试卷引用的公共题删不掉。
    await assert_violates(
        seed.session,
        delete(Question).where(Question.id == public.id),
        constraint="fk_paper_items_question_id_questions",
    )

    assignment = Assignment(
        tenant_id=tenants[0].id, paper_id=papers[0].id, title="作业", assignment_code=f"c-{uuid4().hex[:8]}"
    )
    seed.session.add(assignment)
    await seed.session.flush()
    seed.session.add(
        AssignmentItem(
            tenant_id=tenants[0].id,
            assignment_id=assignment.id,
            question_id=public.id,
            position=0,
            max_score=Decimal(4),
            snapshot={},
        )
    )
    await seed.session.flush()

    # 试卷条目都去掉之后，作业题照样挡住删除。
    page_before = await list_public_questions(seed.session, question_ids=[public.id])
    await seed.session.execute(delete(PaperItem).where(PaperItem.question_id == public.id))
    await assert_violates(
        seed.session,
        delete(Question).where(Question.id == public.id),
        constraint="fk_assignment_items_question_id_questions",
    )
    # 租户的批量删除够不到它（不是本租户的题 → 整批 404），公共题原样还在。
    for role in (Role.TEACHER, Role.SCHOOL_ADMIN):
        ctx = TenantContext(tenant_id=tenants[1].id, role=role, user_id=uuid4())
        with pytest.raises(NotFoundError):
            await batch_delete_questions(
                BatchDeleteQuestionsRequest(ids=[public.id]), ctx, seed.session, InMemoryStorage()
            )
    assert await _count(seed, Question.id == public.id) == 1

    [row] = page_before.rows
    assert (row.paper_item_count, row.assignment_item_count) == (2, 1)
    assert row.adopted_from_tenant_name == "集成一中"
    assert row.status == "public"


async def test_takedown_blocks_new_picks_keeps_existing(seed: SeedFactory) -> None:
    storage = InMemoryStorage()
    source, _key = await _school_question(seed, storage)
    public = (await adopt_question(seed.session, storage, source_question_id=source.id)).question
    tenant = await seed.tenant(kind="school")
    teacher = await seed.user(email=f"t-{uuid4().hex[:6]}@example.com")

    _question, changed = await set_public_visibility(
        seed.session, question_id=public.id, visibility=QuestionVisibility.PRIVATE
    )
    assert changed is True
    with pytest.raises(PaperQuestionUnavailableError):
        await check_question_availability(
            seed.session, tenant_id=tenant.id, user_id=teacher.id, question_ids=[public.id], keep=()
        )
    kept = await check_question_availability(
        seed.session, tenant_id=tenant.id, user_id=teacher.id, question_ids=[public.id], keep={public.id}
    )
    assert kept == {public.id: None}
    [row] = (await list_public_questions(seed.session, status="taken_down", question_ids=[public.id])).rows
    assert row.status == "taken_down"
    with pytest.raises(NotFoundError):
        await set_public_visibility(
            seed.session, question_id=source.id, visibility=QuestionVisibility.PRIVATE
        )


async def test_school_candidate_pool_on_postgres(seed: SeedFactory) -> None:
    storage = InMemoryStorage()
    source, _key = await _school_question(seed, storage)
    page = await list_school_candidates(seed.session, tenant_id=source.tenant_id, keyword="公共")
    assert [(row.question.id, row.tenant_name, row.adopted_question_id) for row in page.rows] == [
        (source.id, "集成一中", None)
    ]
    public = (await adopt_question(seed.session, storage, source_question_id=source.id)).question
    adopted = await list_school_candidates(seed.session, tenant_id=source.tenant_id, adopted=True)
    assert [row.adopted_question_id for row in adopted.rows] == [public.id]
    assert (await list_school_candidates(seed.session, tenant_id=source.tenant_id, adopted=False)).total == 0
