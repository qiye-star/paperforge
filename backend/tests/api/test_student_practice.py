"""自主练习 ``/student/practice*``（docs/plan/13 Task 8，R14/R15/R17）。

重点是隔离：出题**只能**来自本租户校本库、有标准答案、单选 / 多选 / 填空、已入库的题（合并组只出主版本）——
永远拿不到别的教师的私人题、别的租户的题、无答案题、解答题（对 30 次随机请求取并集断言）。``by_mistake`` 只出
自己错题本里未掌握、且仍在练习可见集合里的题。出题响应体不含答案 / 解析；交卷后才给标准答案与解析。
练习不产生任何 ``submission_scores``。
"""

from __future__ import annotations

from decimal import Decimal
from typing import Any
from urllib.parse import unquote
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import SubmissionStatus
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import MistakeBook, PracticeSession, SubmissionScore, TeachingClass
from jianti_adapters.teaching.mistakes_repository import apply_mistake_outcomes
from jianti_core.time import now
from jianti_domains.enums import MistakeSource
from tests.api._learning_seed import (
    ANALYSIS_MARKER,
    PracticePool,
    seed_practice_pool,
    seed_unlinked_student_token,
)
from tests.api._review_seed import set_status
from tests.api._student_env import Q, make_homework
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
async def pool(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
) -> PracticePool:
    return await seed_practice_pool(session_factory, seeded_teacher, seeded_second_teacher)


async def _wrong(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    student: SeededStudent,
    question_ids: list[UUID],
) -> None:
    async with session_factory() as session:
        await apply_mistake_outcomes(
            session,
            tenant_id=seeded_teacher.home_tenant.id,
            student_id=student.student.id,
            outcomes=[(qid, Decimal(0), Decimal(5)) for qid in question_ids],
            source=MistakeSource.ASSIGNMENT,
            source_id=uuid4(),
            now=now(),
        )
        await session.commit()


async def _book(
    session_factory: async_sessionmaker[AsyncSession], student_id: UUID
) -> dict[UUID, MistakeBook]:
    async with session_factory() as session:
        rows = await session.execute(select(MistakeBook).where(MistakeBook.student_id == student_id))
        return {row.question_id: row for row in rows.scalars()}


def _question_ids(body: dict[str, Any]) -> list[UUID]:
    return [UUID(item["questionId"]) for item in body["questions"]]


def _assert_no_answers(text: str, pool: PracticePool) -> None:
    assert '"answer"' not in text
    assert '"analysis"' not in text
    assert '"standardAnswer"' not in text
    assert ANALYSIS_MARKER not in text
    # 签名 URL 里的 key 是百分号编码的，解码后再比。
    assert pool.answer_asset_key not in unquote(text)


# ── 出题选项 ─────────────────────────────────────────────────────────────────


async def test_options_only_count_the_practice_pool(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    pool: PracticePool,
) -> None:
    await _wrong(session_factory, seeded_teacher, seeded_student, [pool.single.id, pool.private.id])
    response = await client.get("/student/practice/options", headers=_auth(seeded_student.token))
    assert response.status_code == 200, response.text
    body = response.json()
    tags = {tag["name"]: tag["count"] for tag in body["tags"]}
    # 「函数」打在全部题上，但只有 7 道练习可见；「方程」只在两道填空上。
    assert tags == {"函数": 7, "方程": 2}
    assert body["subjects"] == ["数学", "物理"]
    assert body["stages"] == ["middle", "high"]
    # 私人题的错题不能练，不计入。
    assert body["mistakeCount"] == 1


# ── 出题隔离 ─────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "payload",
    [
        {"mode": "by_tag", "tags": ["函数"], "count": 5},
        {"mode": "random", "count": 5},
        {"mode": "random", "subject": "数学", "count": 5},
    ],
)
async def test_thirty_draws_never_leave_the_practice_pool(
    client: AsyncClient,
    seeded_student: SeededStudent,
    pool: PracticePool,
    payload: dict[str, Any],
) -> None:
    seen: set[UUID] = set()
    for _ in range(30):
        response = await client.post("/student/practice", json=payload, headers=_auth(seeded_student.token))
        assert response.status_code == 201, response.text
        _assert_no_answers(response.text, pool)
        ids = _question_ids(response.json())
        assert len(ids) == 5
        assert len(set(ids)) == 5
        seen.update(ids)
    assert seen <= pool.valid
    assert not seen & pool.invalid
    assert pool.valid - seen <= {pool.physics.id}  # 30 次 × 5 题，数学池的 6 道都该出现过


async def test_question_view_is_stripped_and_signed(
    client: AsyncClient, seeded_student: SeededStudent, pool: PracticePool
) -> None:
    response = await client.post(
        "/student/practice",
        json={"mode": "by_tag", "tags": ["函数"], "subject": "数学", "count": 30},
        headers=_auth(seeded_student.token),
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["mode"] == "by_tag"
    assert body["results"] is None
    assert body["finishedAt"] is None
    assert set(_question_ids(body)) == pool.valid - {pool.physics.id}
    _assert_no_answers(response.text, pool)
    single = next(item for item in body["questions"] if item["questionId"] == str(pool.single.id))
    question = single["question"]
    assert set(question) == {"number", "type", "stem", "options", "assets", "material"}
    assert [asset["role"] for asset in question["assets"]] == ["question"]
    assert pool.question_asset_key in unquote(question["assets"][0]["url"])
    assert [item["position"] for item in body["questions"]] == list(range(len(body["questions"])))
    assert [item["question"]["number"] for item in body["questions"]] == [
        str(n) for n in range(1, len(body["questions"]) + 1)
    ]


async def test_subject_and_stage_filters_are_strict(
    client: AsyncClient, seeded_student: SeededStudent, pool: PracticePool
) -> None:
    headers = _auth(seeded_student.token)
    for payload in ({"mode": "random", "subject": "物理"}, {"mode": "random", "stage": "high"}):
        response = await client.post("/student/practice", json=payload, headers=headers)
        assert response.status_code == 201, response.text
        assert _question_ids(response.json()) == [pool.physics.id]
    response = await client.post(
        "/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=headers
    )
    assert set(_question_ids(response.json())) == {pool.fill.id, pool.fill_b.id}


async def test_by_mistake_only_draws_unmastered_practicable_mistakes(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    pool: PracticePool,
) -> None:
    await _wrong(
        session_factory,
        seeded_teacher,
        seeded_student,
        [pool.single.id, pool.fill.id, pool.multiple.id, pool.private.id, pool.missing.id, pool.solve.id],
    )
    # multiple 已掌握（连对两次）。
    for _ in range(2):
        async with session_factory() as session:
            await apply_mistake_outcomes(
                session,
                tenant_id=seeded_teacher.home_tenant.id,
                student_id=seeded_student.student.id,
                outcomes=[(pool.multiple.id, Decimal(5), Decimal(5))],
                source=MistakeSource.ASSIGNMENT,
                source_id=uuid4(),
                now=now(),
            )
            await session.commit()
    headers = _auth(seeded_student.token)

    seen: set[UUID] = set()
    for _ in range(30):
        response = await client.post("/student/practice", json={"mode": "by_mistake"}, headers=headers)
        assert response.status_code == 201, response.text
        _assert_no_answers(response.text, pool)
        seen.update(_question_ids(response.json()))
    # 私人题 / 无答案题 / 解答题的错题只能在错题本里看，不能进练习（规格 §7.2）。
    assert seen == {pool.single.id, pool.fill.id}

    # 「重做」带 questionIds：只保留满足条件的，保持请求顺序。
    response = await client.post(
        "/student/practice",
        json={
            "mode": "by_mistake",
            "questionIds": [str(pool.fill.id), str(pool.private.id), str(pool.single.id)],
        },
        headers=headers,
    )
    assert response.status_code == 201, response.text
    assert _question_ids(response.json()) == [pool.fill.id, pool.single.id]

    for ids in ([pool.private.id, pool.missing.id], [pool.multiple.id], [pool.physics.id]):
        response = await client.post(
            "/student/practice",
            json={"mode": "by_mistake", "questionIds": [str(i) for i in ids]},
            headers=headers,
        )
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "practice_no_questions"


async def test_no_questions_is_422(
    client: AsyncClient, seeded_student: SeededStudent, pool: PracticePool
) -> None:
    headers = _auth(seeded_student.token)
    for payload in (
        {"mode": "by_mistake"},  # 错题本是空的
        {"mode": "by_tag", "tags": ["不存在的标签"]},
        {"mode": "random", "subject": "化学"},
    ):
        response = await client.post("/student/practice", json=payload, headers=headers)
        assert response.status_code == 422, (payload, response.text)
        assert response.json()["code"] == "practice_no_questions"


@pytest.mark.parametrize(
    "payload",
    [
        {"mode": "random", "count": 4},
        {"mode": "random", "count": 31},
        {"mode": "by_tag"},
        {"mode": "by_tag", "tags": []},
        {"mode": "random", "questionIds": [str(uuid4())]},
        {"mode": "by_mistake", "questionIds": []},
        {"mode": "by_mistake", "questionIds": [str(uuid4()) for _ in range(31)]},
        {"mode": "random", "stage": "college"},
    ],
)
async def test_invalid_requests_are_422(
    client: AsyncClient, seeded_student: SeededStudent, payload: dict[str, Any]
) -> None:
    response = await client.post("/student/practice", json=payload, headers=_auth(seeded_student.token))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


# ── 未发布作业里的题（终审 A-I1）────────────────────────────────────────────


def _homework_questions(*questions: Any) -> tuple[Q, ...]:
    """把练习池里的题原样布置成作业（``assignment_items.question_id`` 指向同一道题）。"""
    return tuple(Q(q.id, q.type.value, q.answer, q.analysis, Decimal("4")) for q in questions)


def _assert_absent(text: str, question: Any) -> None:
    assert str(question.id) not in text
    assert question.analysis not in text


async def test_questions_in_own_unpublished_assignment_never_drawn_until_published(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
) -> None:
    """学生自己未发布的作业里的题不进任何出题模式（否则交一份空白练习就能看到作业答案）；发布后恢复。"""
    homework = await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=_homework_questions(pool.single, pool.fill),
    )
    hidden = {pool.single.id, pool.fill.id}
    await _wrong(
        session_factory, seeded_teacher, seeded_student, [pool.single.id, pool.fill.id, pool.multiple.id]
    )
    headers = _auth(seeded_student.token)

    for status in (SubmissionStatus.ASSIGNED, SubmissionStatus.AI_GRADED, SubmissionStatus.REVIEWED):
        await set_status(session_factory, homework.submission_id, status)
        seen: set[UUID] = set()
        for payload in (
            {"mode": "random", "count": 5},
            {"mode": "by_tag", "tags": ["函数"], "count": 5},
            {"mode": "by_mistake"},
        ):
            for _ in range(30):
                response = await client.post("/student/practice", json=payload, headers=headers)
                assert response.status_code == 201, response.text
                seen.update(_question_ids(response.json()))
        assert not seen & hidden, status
        assert seen == pool.valid - hidden

        # 错题本「重做」点名要这两道也拿不到。
        response = await client.post(
            "/student/practice",
            json={"mode": "by_mistake", "questionIds": [str(pool.single.id), str(pool.fill.id)]},
            headers=headers,
        )
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "practice_no_questions"

        options = (await client.get("/student/practice/options", headers=headers)).json()
        assert {tag["name"]: tag["count"] for tag in options["tags"]} == {"函数": 5, "方程": 1}
        assert options["mistakeCount"] == 1

        # 错题本本身照常显示（它们是已经发布过的旧错题），只是不能拿去练。
        mistakes = (await client.get("/student/mistakes", headers=headers)).json()
        practicable = {item["questionId"]: item["practicable"] for item in mistakes}
        assert practicable[str(pool.single.id)] is False
        assert practicable[str(pool.multiple.id)] is True

    await set_status(session_factory, homework.submission_id, SubmissionStatus.PUBLISHED)
    response = await client.post(
        "/student/practice",
        json={"mode": "by_mistake", "questionIds": [str(pool.single.id), str(pool.fill.id)]},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    assert _question_ids(response.json()) == [pool.single.id, pool.fill.id]
    seen = set()
    for _ in range(30):
        response = await client.post(
            "/student/practice", json={"mode": "random", "count": 5}, headers=headers
        )
        seen.update(_question_ids(response.json()))
    assert hidden <= seen


async def test_other_students_unpublished_assignment_does_not_hide_questions(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
) -> None:
    """过滤按「本人」的提交：别的学生有一份含这道题的未发布作业，不影响我练它。"""
    await make_homework(
        session_factory,
        seeded_teacher,
        seeded_second_student,
        seeded_class,
        questions=_homework_questions(pool.fill),
    )
    response = await client.post(
        "/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=_auth(seeded_student.token)
    )
    assert set(_question_ids(response.json())) == {pool.fill.id, pool.fill_b.id}
    response = await client.post(
        "/student/practice",
        json={"mode": "by_tag", "tags": ["方程"]},
        headers=_auth(seeded_second_student.token),
    )
    assert _question_ids(response.json()) == [pool.fill_b.id]


async def test_session_opened_before_assignment_stops_revealing_its_questions(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
) -> None:
    """练习先开、作业后布置：读题与交空白卷都不再包含作业里的题（它的标准答案与解析一个字都不出现）。"""
    headers = _auth(seeded_student.token)
    session_id = await _mistake_session(
        client, session_factory, seeded_teacher, seeded_student, [pool.single.id, pool.multiple.id]
    )
    await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=_homework_questions(pool.single),
    )

    response = await client.get(f"/student/practice/{session_id}", headers=headers)
    assert response.status_code == 200, response.text
    assert _question_ids(response.json()) == [pool.multiple.id]

    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": []}, headers=headers
    )
    assert response.status_code == 200, response.text
    assert [item["questionId"] for item in response.json()["items"]] == [str(pool.multiple.id)]
    _assert_absent(response.text, pool.single)

    response = await client.get(f"/student/practice/{session_id}", headers=headers)
    assert response.status_code == 200, response.text
    _assert_absent(response.text, pool.single)
    assert [item["questionId"] for item in response.json()["results"]["items"]] == [str(pool.multiple.id)]


async def test_finished_session_results_hide_questions_later_assigned(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
) -> None:
    """交过卷的旧练习，结果里存着标准答案——那道题被布置进未发布作业后，回看练习也不再显示它。"""
    headers = _auth(seeded_student.token)
    session_id = await _mistake_session(
        client, session_factory, seeded_teacher, seeded_student, [pool.single.id, pool.multiple.id]
    )
    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": []}, headers=headers
    )
    assert response.status_code == 200, response.text
    await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=_homework_questions(pool.single),
    )
    response = await client.get(f"/student/practice/{session_id}", headers=headers)
    assert response.status_code == 200, response.text
    _assert_absent(response.text, pool.single)
    assert [item["questionId"] for item in response.json()["results"]["items"]] == [str(pool.multiple.id)]


async def test_whitespace_only_answer_never_enters_practice(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    pool: PracticePool,
) -> None:
    """答案只有空白（``answer_status = present``）等于没有标准答案：不出题、错题不能重做（终审 A Minor）。"""
    await _wrong(session_factory, seeded_teacher, seeded_student, [pool.blank_answer.id])
    headers = _auth(seeded_student.token)
    response = await client.post(
        "/student/practice",
        json={"mode": "by_mistake", "questionIds": [str(pool.blank_answer.id)]},
        headers=headers,
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "practice_no_questions"
    mistakes = (await client.get("/student/mistakes", headers=headers)).json()
    assert [(item["questionId"], item["practicable"]) for item in mistakes] == [
        (str(pool.blank_answer.id), False)
    ]


# ── 交卷 ─────────────────────────────────────────────────────────────────────


async def _mistake_session(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    student: SeededStudent,
    question_ids: list[UUID],
) -> str:
    await _wrong(session_factory, seeded_teacher, student, question_ids)
    response = await client.post(
        "/student/practice",
        json={"mode": "by_mistake", "questionIds": [str(q) for q in question_ids]},
        headers=_auth(student.token),
    )
    assert response.status_code == 201, response.text
    assert _question_ids(response.json()) == question_ids
    return str(response.json()["id"])


async def test_submit_judges_self_judge_flow_and_mistake_book(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    pool: PracticePool,
) -> None:
    headers = _auth(seeded_student.token)
    session_id = await _mistake_session(
        client,
        session_factory,
        seeded_teacher,
        seeded_student,
        [pool.single.id, pool.multiple.id, pool.fill.id],
    )
    answers = [
        {"questionId": str(pool.single.id), "choiceKeys": ["A"]},
        {"questionId": str(pool.multiple.id), "choiceKeys": ["A"]},
        {"questionId": str(pool.fill.id), "text": "三"},
    ]
    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": answers}, headers=headers
    )
    assert response.status_code == 200, response.text
    body = response.json()
    items = {item["questionId"]: item for item in body["items"]}
    assert items[str(pool.single.id)] == {
        "questionId": str(pool.single.id),
        "correct": True,
        "needsSelfJudge": False,
        "standardAnswer": "A",
        "analysis": pool.single.analysis,
    }
    assert (items[str(pool.multiple.id)]["correct"], items[str(pool.multiple.id)]["needsSelfJudge"]) == (
        False,
        False,
    )
    assert (items[str(pool.fill.id)]["correct"], items[str(pool.fill.id)]["needsSelfJudge"]) == (None, True)
    assert items[str(pool.fill.id)]["standardAnswer"] == "3"
    # 还有题等自判：会话没结束、没有分数。
    assert body["score"] is None

    book = await _book(session_factory, seeded_student.student.id)
    assert book[pool.single.id].correct_streak == 1
    assert (book[pool.multiple.id].wrong_count, book[pool.multiple.id].source) == (2, MistakeSource.PRACTICE)
    assert str(book[pool.multiple.id].source_id) == session_id
    assert book[pool.fill.id].wrong_count == 1  # 待自判的题不入本

    # 第二轮：只补自判；已判定的题答案锁定（这里改选项也不算）。
    answers = [
        {"questionId": str(pool.single.id), "choiceKeys": ["B"]},
        {"questionId": str(pool.fill.id), "text": "三", "selfJudgedCorrect": False},
    ]
    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": answers}, headers=headers
    )
    assert response.status_code == 200, response.text
    body = response.json()
    items = {item["questionId"]: item for item in body["items"]}
    assert items[str(pool.single.id)]["correct"] is True
    assert (items[str(pool.fill.id)]["correct"], items[str(pool.fill.id)]["needsSelfJudge"]) == (False, False)
    assert body["score"] == 33.33

    book = await _book(session_factory, seeded_student.student.id)
    assert book[pool.single.id].correct_streak == 1  # 第一轮的结果不重复计入
    assert book[pool.multiple.id].wrong_count == 2
    assert (book[pool.fill.id].wrong_count, book[pool.fill.id].source) == (2, MistakeSource.PRACTICE)

    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": []}, headers=headers
    )
    assert response.status_code == 409
    assert response.json()["code"] == "resource_not_writable"

    async with session_factory() as session:
        assert (await session.execute(select(func.count()).select_from(SubmissionScore))).scalar_one() == 0
        stored = await session.get(PracticeSession, UUID(session_id))
        assert stored is not None
        assert stored.finished_at is not None
        assert Decimal(str(stored.score)) == Decimal("33.33")

    response = await client.get(f"/student/practice/{session_id}", headers=headers)
    assert response.status_code == 200
    detail = response.json()
    assert detail["finishedAt"] is not None
    assert detail["results"]["score"] == 33.33
    assert len(detail["results"]["items"]) == 3


async def test_submit_fill_match_self_judged_correct_and_new_practice_mistakes(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_student: SeededStudent,
    pool: PracticePool,
) -> None:
    headers = _auth(seeded_student.token)
    response = await client.post(
        "/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=headers
    )
    session_id = response.json()["id"]
    answers = [
        {"questionId": str(pool.fill.id), "text": " 3 "},
        {"questionId": str(pool.fill_b.id), "text": "X = 2"},
    ]
    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": answers}, headers=headers
    )
    assert response.status_code == 200, response.text
    assert response.json()["score"] == 100.0
    assert all(item["correct"] is True for item in response.json()["items"])
    assert await _book(session_factory, seeded_student.student.id) == {}

    response = await client.post(
        "/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=headers
    )
    session_id = response.json()["id"]
    answers = [
        {"questionId": str(pool.fill.id), "text": "三", "selfJudgedCorrect": True},
        {"questionId": str(pool.fill_b.id)},  # 空白 = 错
    ]
    response = await client.post(
        f"/student/practice/{session_id}/submit", json={"answers": answers}, headers=headers
    )
    assert response.status_code == 200, response.text
    assert response.json()["score"] == 50.0
    book = await _book(session_factory, seeded_student.student.id)
    assert set(book) == {pool.fill_b.id}
    assert (book[pool.fill_b.id].source, str(book[pool.fill_b.id].source_id)) == (
        MistakeSource.PRACTICE,
        session_id,
    )


async def test_submit_rejects_foreign_or_duplicate_question_ids(
    client: AsyncClient, seeded_student: SeededStudent, pool: PracticePool
) -> None:
    headers = _auth(seeded_student.token)
    response = await client.post(
        "/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=headers
    )
    session_id = response.json()["id"]
    for answers in (
        [{"questionId": str(pool.single.id), "choiceKeys": ["A"]}],
        [{"questionId": str(pool.fill.id), "text": "3"}, {"questionId": str(pool.fill.id), "text": "3"}],
    ):
        response = await client.post(
            f"/student/practice/{session_id}/submit", json={"answers": answers}, headers=headers
        )
        assert response.status_code == 422, response.text


# ── 历史与归属 ───────────────────────────────────────────────────────────────


async def test_history_and_other_students_sessions_are_404(
    client: AsyncClient,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    pool: PracticePool,
) -> None:
    headers = _auth(seeded_student.token)
    first = (
        await client.post("/student/practice", json={"mode": "random", "count": 5}, headers=headers)
    ).json()
    second = (
        await client.post("/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=headers)
    ).json()

    response = await client.get(f"/student/practice/{first['id']}", headers=headers)
    assert response.status_code == 200
    assert response.json()["results"] is None
    _assert_no_answers(response.text, pool)

    response = await client.get("/student/practice", headers=headers)
    assert response.status_code == 200
    history = response.json()
    assert [item["id"] for item in history] == [second["id"], first["id"]]
    assert history[0] == {
        "id": second["id"],
        "mode": "by_tag",
        "status": "in_progress",
        "startedAt": history[0]["startedAt"],
        "finishedAt": None,
        "score": None,
        "questionCount": 2,
    }

    other = _auth(seeded_second_student.token)
    assert (await client.get("/student/practice", headers=other)).json() == []
    assert (await client.get(f"/student/practice/{first['id']}", headers=other)).status_code == 404
    response = await client.post(
        f"/student/practice/{first['id']}/submit", json={"answers": []}, headers=other
    )
    assert response.status_code == 404
    assert (await client.get(f"/student/practice/{uuid4()}", headers=headers)).status_code == 404


async def test_teacher_and_unlinked_student(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    mint_token: MintTokenFn,
    pool: PracticePool,
) -> None:
    teacher = _auth(mint_token())
    assert (await client.get("/student/practice/options", headers=teacher)).status_code == 404
    assert (
        await client.post("/student/practice", json={"mode": "random"}, headers=teacher)
    ).status_code == 404

    unlinked = _auth(await seed_unlinked_student_token(session_factory, seeded_teacher, mint_token))
    assert (await client.get("/student/practice", headers=unlinked)).json() == []
    options = (await client.get("/student/practice/options", headers=unlinked)).json()
    assert options == {"tags": [], "subjects": [], "stages": [], "mistakeCount": 0}
    response = await client.post("/student/practice", json={"mode": "random"}, headers=unlinked)
    assert response.status_code == 404
    assert response.json()["code"] == "student_not_linked"


# ── 进度与作答回显 ───────────────────────────────────────────────────────────


async def test_status_and_answers_echo_through_two_round_submit(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    pool: PracticePool,
) -> None:
    """``status``：没交过 ``in_progress`` → 第一轮交了、有填空待自判 ``awaiting_confirm``
    → 全部判定 ``completed``；
    ``answers`` 回显自己交过的作答（第一轮起锁定），别人的会话仍然 404。
    """
    headers = _auth(seeded_student.token)
    session_id = await _mistake_session(
        client, session_factory, seeded_teacher, seeded_student, [pool.single.id, pool.fill.id]
    )

    async def state() -> tuple[str, dict[str, Any]]:
        history = (await client.get("/student/practice", headers=headers)).json()
        [row] = [item for item in history if item["id"] == session_id]
        detail = await client.get(f"/student/practice/{session_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        body = detail.json()
        assert body["status"] == row["status"]
        return row["status"], body

    status, body = await state()
    assert status == "in_progress"
    assert body["answers"] is None and body["results"] is None

    response = await client.post(
        f"/student/practice/{session_id}/submit",
        json={
            "answers": [
                {"questionId": str(pool.single.id), "choiceKeys": ["A"]},
                {"questionId": str(pool.fill.id), "text": "三"},
            ]
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    status, body = await state()
    assert status == "awaiting_confirm"
    assert body["finishedAt"] is None
    answers = {item["questionId"]: item for item in body["answers"]}
    assert answers == {
        str(pool.single.id): {
            "questionId": str(pool.single.id),
            "choiceKeys": ["A"],
            "text": None,
            "selfJudgedCorrect": None,
        },
        str(pool.fill.id): {
            "questionId": str(pool.fill.id),
            "choiceKeys": None,
            "text": "三",
            "selfJudgedCorrect": None,
        },
    }

    # 越权：别人的会话仍然 404，响应里没有我的作答。
    other = _auth(seeded_second_student.token)
    response = await client.get(f"/student/practice/{session_id}", headers=other)
    assert response.status_code == 404
    assert "三" not in response.text
    assert (await client.get("/student/practice", headers=other)).json() == []

    response = await client.post(
        f"/student/practice/{session_id}/submit",
        json={
            "answers": [{"questionId": str(pool.fill.id), "text": "改了也不算", "selfJudgedCorrect": True}]
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    status, body = await state()
    assert status == "completed"
    answers = {item["questionId"]: item for item in body["answers"]}
    assert answers[str(pool.fill.id)]["text"] == "三"  # 作答内容第一轮就锁定
    assert answers[str(pool.fill.id)]["selfJudgedCorrect"] is True
    assert answers[str(pool.single.id)]["choiceKeys"] == ["A"]


async def test_answers_echo_hides_questions_later_assigned(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
    pool: PracticePool,
) -> None:
    """回显的作答与 ``results`` 同一口径：后来被布置进自己未发布作业的题一并消失（A-I1）。"""
    headers = _auth(seeded_student.token)
    response = await client.post(
        "/student/practice", json={"mode": "by_tag", "tags": ["方程"]}, headers=headers
    )
    session_id = response.json()["id"]
    response = await client.post(
        f"/student/practice/{session_id}/submit",
        json={
            "answers": [
                {"questionId": str(pool.fill.id), "text": "三"},
                {"questionId": str(pool.fill_b.id), "text": "x=2"},
            ]
        },
        headers=headers,
    )
    assert response.status_code == 200, response.text
    await make_homework(
        session_factory,
        seeded_teacher,
        seeded_student,
        seeded_class,
        questions=_homework_questions(pool.fill),
    )

    body = (await client.get(f"/student/practice/{session_id}", headers=headers)).json()
    assert [item["questionId"] for item in body["answers"]] == [str(pool.fill_b.id)]
    assert [item["questionId"] for item in body["results"]["items"]] == [str(pool.fill_b.id)]
