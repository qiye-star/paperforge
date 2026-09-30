"""题目可见性单一谓词在真实 PostgreSQL 上（docs/plan/14 A5，决策 E5，裁定 R5）。

``tests/api/test_question_visibility.py`` 在内存 SQLite 上验过端点；这里钉住 PostgreSQL 上的 SQL 本身：
``COALESCE`` 等价的有效创建者（相关子查询、外层已 join ``documents`` 时不被自动关联吃掉）、
合并组「调用方的卡片」的 ``EXISTS``、平台租户跨租户读，以及练习池的 ``{school, public}``。
"""

from __future__ import annotations

from typing import NamedTuple
from uuid import UUID, uuid4

import pytest

from jianti_adapters.bank.search_repository import BankQuery, bank_stats, cards_for_ids, search_cards
from jianti_adapters.db.enums import QuestionVisibility
from jianti_adapters.db.models import Question, Student, Tenant
from jianti_adapters.db.models.bank import QuestionMergeGroup
from jianti_adapters.papers.repository import check_question_availability
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_adapters.teaching import practice_repository as practice
from jianti_adapters.teaching.question_snapshots import load_question_snapshots
from jianti_adapters.teaching.snapshots import snapshot_signer
from jianti_api.files_acl import authorize_key
from jianti_core.errors import NotFoundError, PaperQuestionUnavailableError
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.storage_keys import Bucket, crop_key, parse_key
from tests.integration._seed import SeedFactory


class Env(NamedTuple):
    school: Tenant
    other: Tenant
    teacher_a: UUID
    teacher_b: UUID
    teacher_c: UUID
    student: Student
    #: A 上传、``questions.created_by`` 为空。
    a_private: Question
    a_private_key: str
    #: B 上传、``questions.created_by = A``。
    a_in_b_document: Question
    b_private: Question
    a_school: Question
    platform_public: Question
    platform_public_key: str
    platform_private: Question
    platform_private_key: str


async def _env(seed: SeedFactory) -> Env:
    school = await seed.tenant(kind="school")
    other = await seed.tenant(kind="school")
    teacher_a = await seed.user(email="a@example.com")
    teacher_b = await seed.user(email="b@example.com")
    teacher_c = await seed.user(email="c@example.com")
    student_user = await seed.user(email="s@example.com")
    student = Student(tenant_id=school.id, student_no="S1", name="学生", user_id=student_user.id)
    seed.session.add(student)

    def doc_fields(created_by: UUID | None) -> dict[str, object]:
        return {"status": "complete", "subject": "数学", "grade": "七年级", "created_by": created_by}

    doc_a = await seed.document(school.id, name="A 的卷", **doc_fields(teacher_a.id))
    sec_a = await seed.section(doc_a)
    a_private = await seed.question(doc_a, sec_a, "1", status="approved")
    a_school = await seed.question(doc_a, sec_a, "2", status="approved", visibility="school")
    a_asset = uuid4()
    a_private_key = crop_key(doc_a.id, a_private.id, a_asset)
    await seed.question_asset(a_private, id=a_asset, crop_key=a_private_key)

    doc_b = await seed.document(school.id, name="B 的卷", **doc_fields(teacher_b.id))
    sec_b = await seed.section(doc_b)
    b_private = await seed.question(doc_b, sec_b, "1", status="approved")
    a_in_b_document = await seed.question(doc_b, sec_b, "2", status="approved", created_by=teacher_a.id)

    doc_p = await seed.document(PLATFORM_TENANT_ID, name="公共卷", **doc_fields(None))
    sec_p = await seed.section(doc_p)
    platform_public = await seed.question(doc_p, sec_p, "1", status="approved", visibility="public")
    platform_private = await seed.question(doc_p, sec_p, "2", status="approved")
    keys = []
    for question in (platform_public, platform_private):
        asset_id = uuid4()
        key = crop_key(doc_p.id, question.id, asset_id)
        await seed.question_asset(question, id=asset_id, crop_key=key)
        keys.append(key)
    return Env(
        school=school,
        other=other,
        teacher_a=teacher_a.id,
        teacher_b=teacher_b.id,
        teacher_c=teacher_c.id,
        student=student,
        a_private=a_private,
        a_private_key=a_private_key,
        a_in_b_document=a_in_b_document,
        b_private=b_private,
        a_school=a_school,
        platform_public=platform_public,
        platform_public_key=keys[0],
        platform_private=platform_private,
        platform_private_key=keys[1],
    )


async def _search_ids(seed: SeedFactory, tenant_id: UUID, user_id: UUID) -> set[UUID]:
    rows, total = await search_cards(seed.session, tenant_id=tenant_id, user_id=user_id, query=BankQuery())
    assert total == len(rows)
    return {row.id for row in rows}


async def test_same_school_teachers_only_see_own_private_plus_shared(seed: SeedFactory) -> None:
    env = await _env(seed)
    shared = {env.a_school.id, env.platform_public.id}
    assert await _search_ids(seed, env.school.id, env.teacher_a) == {
        env.a_private.id,
        env.a_in_b_document.id,
        *shared,
    }
    assert await _search_ids(seed, env.school.id, env.teacher_b) == {env.b_private.id, *shared}
    stats = await bank_stats(seed.session, tenant_id=env.school.id, user_id=env.teacher_b)
    assert (stats.total, stats.approved) == (3, 3)

    cards = await cards_for_ids(
        seed.session,
        tenant_id=env.school.id,
        user_id=env.teacher_b,
        ids=[env.a_private.id, env.platform_public.id, env.platform_private.id, env.a_school.id],
    )
    assert [card.id for card in cards] == [env.platform_public.id, env.a_school.id]

    with pytest.raises(PaperQuestionUnavailableError) as raised:
        await check_question_availability(
            seed.session,
            tenant_id=env.school.id,
            user_id=env.teacher_b,
            question_ids=[env.a_private.id, env.platform_public.id, env.platform_private.id],
            keep=(),
        )
    assert raised.value.extra["question_ids"] == [str(env.a_private.id), str(env.platform_private.id)]
    # 已保存的条目（keep）不看可见性：平台私人题（下架后的公共题）与同校私人题照常保留。
    kept = await check_question_availability(
        seed.session,
        tenant_id=env.school.id,
        user_id=env.teacher_b,
        question_ids=[env.a_private.id, env.platform_private.id],
        keep={env.a_private.id, env.platform_private.id},
    )
    assert set(kept) == {env.a_private.id, env.platform_private.id}


async def test_other_school_sees_only_platform_public(seed: SeedFactory) -> None:
    env = await _env(seed)
    assert await _search_ids(seed, env.other.id, env.teacher_c) == {env.platform_public.id}
    # 别校的题即使在 keep 里也不行（只放行本租户与平台租户）。
    with pytest.raises(PaperQuestionUnavailableError):
        await check_question_availability(
            seed.session,
            tenant_id=env.other.id,
            user_id=env.teacher_c,
            question_ids=[env.a_school.id],
            keep={env.a_school.id},
        )


async def test_merge_group_card_is_per_caller(seed: SeedFactory) -> None:
    env = await _env(seed)
    group = QuestionMergeGroup(
        tenant_id=env.school.id,
        owner_id=env.teacher_a,
        fingerprint="f" * 64,
        main_question_id=env.a_private.id,
    )
    seed.session.add(group)
    await seed.session.flush()
    env.a_private.merge_group_id = group.id
    env.b_private.merge_group_id = group.id
    await seed.session.flush()

    assert env.b_private.id in await _search_ids(seed, env.school.id, env.teacher_b)
    assert env.b_private.id not in await _search_ids(seed, env.school.id, env.teacher_a)
    cards = await cards_for_ids(
        seed.session, tenant_id=env.school.id, user_id=env.teacher_b, ids=[env.a_private.id]
    )
    assert [card.id for card in cards] == [env.b_private.id]


async def test_practice_pool_is_school_plus_platform_public(seed: SeedFactory) -> None:
    env = await _env(seed)
    visible = await practice.practicable_question_ids(
        seed.session,
        tenant_id=env.school.id,
        student_id=env.student.id,
        question_ids=[
            env.a_private.id,
            env.a_school.id,
            env.b_private.id,
            env.platform_public.id,
            env.platform_private.id,
        ],
    )
    assert visible == {env.a_school.id, env.platform_public.id}


async def test_files_acl_platform_images(seed: SeedFactory) -> None:
    env = await _env(seed)
    ctx_c = TenantContext(tenant_id=env.other.id, role=Role.TEACHER, user_id=env.teacher_c)
    bucket = await authorize_key(seed.session, ctx_c, parse_key(env.platform_public_key), write=False)
    assert bucket is Bucket.PUBLIC
    for key in (env.platform_private_key, env.a_private_key):
        with pytest.raises(NotFoundError):
            await authorize_key(seed.session, ctx_c, parse_key(key), write=False)
    # 平台对象只读：写票据一律 404。
    with pytest.raises(NotFoundError):
        await authorize_key(seed.session, ctx_c, parse_key(env.platform_public_key), write=True)

    # 下架后仍被本校试卷引用 → 可读（R5）。
    env.platform_public.visibility = QuestionVisibility.PRIVATE
    await seed.session.flush()
    with pytest.raises(NotFoundError):
        await authorize_key(seed.session, ctx_c, parse_key(env.platform_public_key), write=False)
    paper = await seed.paper(env.other)
    await seed.paper_item(paper, env.platform_public, position=0)
    bucket = await authorize_key(seed.session, ctx_c, parse_key(env.platform_public_key), write=False)
    assert bucket is Bucket.PUBLIC

    # 同校：A5b 起 A 的私人题图对 B 是 404，对 A 自己在私有文档桶。
    ctx_b = TenantContext(tenant_id=env.school.id, role=Role.TEACHER, user_id=env.teacher_b)
    with pytest.raises(NotFoundError):
        await authorize_key(seed.session, ctx_b, parse_key(env.a_private_key), write=False)
    ctx_a = TenantContext(tenant_id=env.school.id, role=Role.TEACHER, user_id=env.teacher_a)
    assert (
        await authorize_key(seed.session, ctx_a, parse_key(env.a_private_key), write=False)
        is Bucket.DOCUMENTS
    )
    # 校管（终审 I4）：老师的私人题图、原卷 404；共享到校本后题图可读。
    ctx_admin = TenantContext(tenant_id=env.school.id, role=Role.SCHOOL_ADMIN, user_id=None)
    with pytest.raises(NotFoundError):
        await authorize_key(seed.session, ctx_admin, parse_key(env.a_private_key), write=False)
    with pytest.raises(NotFoundError):
        await authorize_key(
            seed.session,
            ctx_admin,
            parse_key(f"documents/{env.a_private.document_id}/original/source.pdf"),
            write=False,
        )
    env.a_private.visibility = QuestionVisibility.SCHOOL
    await seed.session.flush()
    assert (
        await authorize_key(seed.session, ctx_admin, parse_key(env.a_private_key), write=False)
        is Bucket.DOCUMENTS
    )


async def test_snapshot_signer_uses_the_public_bucket_for_platform_images(seed: SeedFactory) -> None:
    env = await _env(seed)
    snapshots = await load_question_snapshots(
        seed.session, tenant_id=env.school.id, question_ids=[env.platform_public.id, env.a_private.id]
    )
    assert [question_id for question_id, _snapshot in snapshots] == [env.platform_public.id, env.a_private.id]
    signer = await snapshot_signer(
        seed.session, InMemoryStorage(), tenant_id=env.school.id, snapshots=[s for _qid, s in snapshots]
    )
    public, own = [await signer.sign(snapshot, expires=300) for _qid, snapshot in snapshots]
    assert "/public?" in public["assets"][0]["url"]
    assert "/documents?" in own["assets"][0]["url"]
    # 别的学校读不到本校的题（只按本租户 + 平台取数）。
    foreign = await load_question_snapshots(
        seed.session, tenant_id=env.other.id, question_ids=[env.a_school.id]
    )
    assert foreign == []
