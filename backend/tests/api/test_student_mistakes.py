"""错题本：``apply_mistake_outcomes`` 与 ``/student/mistakes`` 三个端点（docs/plan/13 Task 8，R15/R17）。

- 入本规则：得分率 < 0.6 入本、= 0.6 不入；同题再错累加；连对两次掌握；已掌握再错回到未掌握；满分 0 不参与。
- 端点：默认不含已掌握；``includeMastered=true`` 含；删除 204 后不再出现；标记已掌握；``practicable`` 只对
  练习可见集合里的题为真（来自教师私人题的错题能看、不能练，规格 §7.2）；别的学生的错题不可见 /
  不可删（404）。
"""

from __future__ import annotations

from datetime import timedelta
from decimal import Decimal
from urllib.parse import unquote
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import MistakeBook
from jianti_adapters.teaching.mistakes_repository import apply_mistake_outcomes
from jianti_core.time import now
from jianti_domains.enums import MistakeSource
from tests.api._learning_seed import PracticePool, seed_practice_pool, seed_unlinked_student_token
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _apply(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    tenant_id: UUID,
    student_id: UUID,
    outcomes: list[tuple[UUID, Decimal, Decimal]],
    source: MistakeSource = MistakeSource.ASSIGNMENT,
    source_id: UUID | None = None,
    at: object = None,
) -> None:
    async with session_factory() as session:
        await apply_mistake_outcomes(
            session,
            tenant_id=tenant_id,
            student_id=student_id,
            outcomes=outcomes,
            source=source,
            source_id=source_id or uuid4(),
            now=at if at is not None else now(),  # type: ignore[arg-type]
        )
        await session.commit()


async def _rows(
    session_factory: async_sessionmaker[AsyncSession], student_id: UUID
) -> dict[UUID, MistakeBook]:
    async with session_factory() as session:
        rows = await session.execute(select(MistakeBook).where(MistakeBook.student_id == student_id))
        return {row.question_id: row for row in rows.scalars()}


# ── apply_mistake_outcomes ───────────────────────────────────────────────────


async def test_rate_below_threshold_enters_the_book_and_at_threshold_does_not(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    wrong_q, ok_q = uuid4(), uuid4()
    source_id = uuid4()
    at = now()
    await _apply(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        student_id=seeded_student.student.id,
        outcomes=[(wrong_q, Decimal("5"), Decimal("10")), (ok_q, Decimal("6"), Decimal("10"))],
        source_id=source_id,
        at=at,
    )
    rows = await _rows(session_factory, seeded_student.student.id)
    assert set(rows) == {wrong_q}
    row = rows[wrong_q]
    assert row.tenant_id == seeded_teacher.home_tenant.id
    assert (row.wrong_count, row.correct_streak, row.mastered_at) == (1, 0, None)
    assert (row.source, row.source_id) == (MistakeSource.ASSIGNMENT, source_id)
    assert row.first_wrong_at == row.last_wrong_at


async def test_wrong_again_accumulates_and_keeps_first_wrong_at(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    q = uuid4()
    first, second = now() - timedelta(days=3), now()
    practice_id = uuid4()
    tenant_id, student_id = seeded_teacher.home_tenant.id, seeded_student.student.id
    await _apply(
        session_factory,
        tenant_id=tenant_id,
        student_id=student_id,
        outcomes=[(q, Decimal(0), Decimal(5))],
        at=first,
    )
    await _apply(
        session_factory,
        tenant_id=tenant_id,
        student_id=student_id,
        outcomes=[(q, Decimal(1), Decimal(5))],
        source=MistakeSource.PRACTICE,
        source_id=practice_id,
        at=second,
    )
    row = (await _rows(session_factory, student_id))[q]
    assert row.wrong_count == 2
    assert row.first_wrong_at.replace(tzinfo=None) == first.replace(tzinfo=None)
    assert row.last_wrong_at.replace(tzinfo=None) == second.replace(tzinfo=None)
    assert (row.source, row.source_id) == (MistakeSource.PRACTICE, practice_id)


async def test_two_corrects_master_and_a_new_wrong_clears_mastery(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    q = uuid4()
    tenant_id, student_id = seeded_teacher.home_tenant.id, seeded_student.student.id
    wrong, right = (q, Decimal(0), Decimal(4)), (q, Decimal(4), Decimal(4))
    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=[wrong])
    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=[right])
    row = (await _rows(session_factory, student_id))[q]
    assert (row.correct_streak, row.mastered_at) == (1, None)

    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=[right])
    row = (await _rows(session_factory, student_id))[q]
    assert row.correct_streak == 2
    assert row.mastered_at is not None

    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=[wrong])
    row = (await _rows(session_factory, student_id))[q]
    assert (row.wrong_count, row.correct_streak, row.mastered_at) == (2, 0, None)


async def test_correct_answer_outside_the_book_and_zero_max_do_nothing(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    right_q, zero_q = uuid4(), uuid4()
    await _apply(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        student_id=seeded_student.student.id,
        outcomes=[(right_q, Decimal(5), Decimal(5)), (zero_q, Decimal(0), Decimal(0))],
    )
    assert await _rows(session_factory, seeded_student.student.id) == {}


async def test_the_same_question_twice_in_one_batch_is_applied_in_order(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
) -> None:
    q = uuid4()
    await _apply(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        student_id=seeded_student.student.id,
        outcomes=[(q, Decimal(0), Decimal(1)), (q, Decimal(0), Decimal(1))],
    )
    assert (await _rows(session_factory, seeded_student.student.id))[q].wrong_count == 2


# ── 端点 ─────────────────────────────────────────────────────────────────────


async def _seed_book(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    pool: PracticePool,
) -> None:
    """``single`` / ``private`` / ``missing`` 未掌握，``fill`` 已掌握（错一次、对两次）。"""
    tenant_id, student_id = seeded_teacher.home_tenant.id, seeded_student.student.id
    wrong = [(q.id, Decimal(0), Decimal(5)) for q in (pool.single, pool.private, pool.missing, pool.fill)]
    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=wrong)
    right = [(pool.fill.id, Decimal(5), Decimal(5))]
    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=right)
    await _apply(session_factory, tenant_id=tenant_id, student_id=student_id, outcomes=right)


async def test_list_excludes_mastered_by_default_and_flags_practicable(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_student: SeededStudent,
) -> None:
    pool = await seed_practice_pool(session_factory, seeded_teacher, seeded_second_teacher)
    await _seed_book(session_factory, seeded_teacher, seeded_student, pool)

    response = await client.get("/student/mistakes", headers=_auth(seeded_student.token))
    assert response.status_code == 200, response.text
    items = {UUID(item["questionId"]): item for item in response.json()}
    assert set(items) == {pool.single.id, pool.private.id, pool.missing.id}
    # 来自教师私人题 / 无答案题的错题只能看、不能练（规格 §7.2 的隔离优先）。
    assert items[pool.single.id]["practicable"] is True
    assert items[pool.private.id]["practicable"] is False
    assert items[pool.missing.id]["practicable"] is False

    single = items[pool.single.id]
    assert single["wrongCount"] == 1
    assert single["source"] == "assignment"
    assert single["masteredAt"] is None
    # 错题本里的题带答案与解析（学生此刻已经看过得分）。
    assert single["question"]["answer"] == "A"
    assert single["question"]["analysis"].endswith("-1")
    assert single["question"]["type"] == "single"
    assert [option["key"] for option in single["question"]["options"]] == list("ABCD")
    # 答案图也随答案给出；签名 URL，没有对象 key。
    roles = sorted(asset["role"] for asset in single["question"]["assets"])
    assert roles == ["answer", "question"]
    assert all("url" in asset and "key" not in asset for asset in single["question"]["assets"])
    assert any(pool.answer_asset_key in unquote(asset["url"]) for asset in single["question"]["assets"])
    # 无标准答案的题不给答案。
    assert items[pool.missing.id]["question"]["answer"] is None

    response = await client.get(
        "/student/mistakes", params={"includeMastered": "true"}, headers=_auth(seeded_student.token)
    )
    assert response.status_code == 200
    by_id = {UUID(item["questionId"]): item for item in response.json()}
    assert set(by_id) == {pool.single.id, pool.private.id, pool.missing.id, pool.fill.id}
    assert by_id[pool.fill.id]["masteredAt"] is not None


async def test_remove_then_gone_and_mark_mastered(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_student: SeededStudent,
) -> None:
    pool = await seed_practice_pool(session_factory, seeded_teacher, seeded_second_teacher)
    await _seed_book(session_factory, seeded_teacher, seeded_student, pool)
    headers = _auth(seeded_student.token)

    response = await client.delete(f"/student/mistakes/{pool.private.id}", headers=headers)
    assert response.status_code == 204
    assert response.content == b""
    listed = {item["questionId"] for item in (await client.get("/student/mistakes", headers=headers)).json()}
    assert str(pool.private.id) not in listed
    assert (await client.delete(f"/student/mistakes/{pool.private.id}", headers=headers)).status_code == 404

    response = await client.post(f"/student/mistakes/{pool.single.id}/mastered", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["questionId"] == str(pool.single.id)
    assert body["masteredAt"] is not None
    listed = {item["questionId"] for item in (await client.get("/student/mistakes", headers=headers)).json()}
    assert listed == {str(pool.missing.id)}

    # 不在本里的题：404。
    response = await client.post(f"/student/mistakes/{pool.multiple.id}/mastered", headers=headers)
    assert response.status_code == 404


async def test_other_students_mistakes_are_invisible_and_untouchable(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
) -> None:
    pool = await seed_practice_pool(session_factory, seeded_teacher, seeded_second_teacher)
    await _seed_book(session_factory, seeded_teacher, seeded_student, pool)
    other = _auth(seeded_second_student.token)

    response = await client.get("/student/mistakes", params={"includeMastered": "true"}, headers=other)
    assert response.status_code == 200
    assert response.json() == []
    assert (await client.delete(f"/student/mistakes/{pool.single.id}", headers=other)).status_code == 404
    assert (
        await client.post(f"/student/mistakes/{pool.single.id}/mastered", headers=other)
    ).status_code == 404

    rows = await _rows(session_factory, seeded_student.student.id)
    assert pool.single.id in rows
    assert rows[pool.single.id].mastered_at is None


async def test_teacher_cannot_use_student_endpoints(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    headers = _auth(mint_token())
    assert (await client.get("/student/mistakes", headers=headers)).status_code == 404
    assert (await client.delete(f"/student/mistakes/{uuid4()}", headers=headers)).status_code == 404


async def test_unlinked_student_gets_empty_list_and_404_for_single_resources(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    mint_token: MintTokenFn,
) -> None:
    headers = _auth(await seed_unlinked_student_token(session_factory, seeded_teacher, mint_token))
    response = await client.get("/student/mistakes", headers=headers)
    assert response.status_code == 200
    assert response.json() == []
    response = await client.post(f"/student/mistakes/{uuid4()}/mastered", headers=headers)
    assert response.status_code == 404
    assert response.json()["code"] == "student_not_linked"
