"""``POST /questions/batch-update`` —— 一次请求对本租户多道题做各自不同的局部更新。

阶段 10「采纳全部文字层/视觉」的服务端落点（实施计划 §3.5 的硬要求：批量采纳必须把产生的
保存请求打包发送，而不是逐题串行 PATCH）。

覆盖：一次请求把 3 道题设成不同的值 / 批量 ``status=approved`` 清 ``needs_human_review`` /
一条非法（题号撞车）→ 409 且 ``extra.failedIndex`` 指向它、**整批一行不落** / 跨租户
questionId → 404 且整批不落 / 重复 questionId → 422 / 超过 500 条 → 422 / ``tagIds`` 整组替换
与跨租户 tag 404（回滚掉同批此前的写入）/ 与单题 PATCH 的逐字段一致性。

**这些断言全部打库**（``session_factory`` 直查），不只看状态码——"整批没写入"这件事只有行
状态能证明。
"""

from __future__ import annotations

from typing import NamedTuple
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import AnswerStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


_BBOX = {"x": 1.0, "y": 2.0, "width": 3.0, "height": 4.0}


class SeededTags(NamedTuple):
    """home 租户两个标签（第一个已挂到 ``questions[0]``）+ 一个他租户标签。"""

    first: UUID  # 已挂在 questions[0] 上
    second: UUID
    foreign: UUID  # other_tenant 的标签


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_tags(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> SeededTags:
    async with session_factory() as session:
        first = Tag(tenant_id=seeded_teacher.home_tenant.id, name="标签A")
        second = Tag(tenant_id=seeded_teacher.home_tenant.id, name="标签B")
        foreign = Tag(tenant_id=seeded_teacher.other_tenant.id, name="他校标签")
        session.add_all([first, second, foreign])
        await session.flush()
        session.add(
            QuestionTag(
                tenant_id=seeded_teacher.home_tenant.id,
                question_id=seeded_questions.questions[0].id,
                tag_id=first.id,
            )
        )
        await session.commit()
        return SeededTags(first=first.id, second=second.id, foreign=foreign.id)


async def _question_state(
    session_factory: async_sessionmaker[AsyncSession], question_id: UUID
) -> Question:
    """绕过请求会话直查一行——"没写进去"只能由行状态证明。"""
    async with session_factory() as session:
        return (
            await session.execute(select(Question).where(Question.id == question_id))
        ).scalar_one()


async def _tag_ids_of(
    session_factory: async_sessionmaker[AsyncSession], question_id: UUID
) -> set[UUID]:
    async with session_factory() as session:
        return set(
            (
                await session.execute(
                    select(QuestionTag.tag_id).where(QuestionTag.question_id == question_id)
                )
            )
            .scalars()
            .all()
        )


async def _seed_pending_question(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_questions: SeededQuestions,
    *,
    number: str,
    needs_human_review: bool = True,
) -> UUID:
    async with session_factory() as session:
        question = Question(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            section_id=seeded_questions.questions[0].section_id,
            number=number,
            type=QuestionType.SINGLE,
            stem=f"待审题 {number}",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
            needs_human_review=needs_human_review,
        )
        session.add(question)
        await session.commit()
        return question.id


# ── 一次请求改多道题、各自不同的字段 ─────────────────────────


async def test_batch_updates_three_questions_with_different_fields(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """模拟 ADOPT_ALL：题 1 改题干（采纳文字层）、题 2 改答案、题 3 改选项。"""
    first, second, third = seeded_questions.questions
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(first.id), "stem": "采纳文字层的题干"},
                {"questionId": str(second.id), "answer": "B"},
                {"questionId": str(third.id), "options": [{"key": "A", "content": "选项甲"}]},
            ]
        },
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"updatedCount": 3}

    after_first = await _question_state(session_factory, first.id)
    assert after_first.stem == "采纳文字层的题干"
    assert after_first.answer == first.answer  # 其余字段不动
    assert after_first.options is None

    after_second = await _question_state(session_factory, second.id)
    assert after_second.answer == "B"
    assert after_second.answer_status == AnswerStatus.PRESENT  # R18
    assert after_second.stem == second.stem

    after_third = await _question_state(session_factory, third.id)
    assert after_third.options == [{"key": "A", "content": "选项甲"}]
    assert after_third.stem == third.stem


async def test_batch_approved_clears_needs_human_review_for_every_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    first = await _seed_pending_question(session_factory, seeded_questions, number="50")
    second = await _seed_pending_question(session_factory, seeded_questions, number="51")
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(first), "status": "approved"},
                {"questionId": str(second), "status": "approved"},
            ]
        },
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"updatedCount": 2}

    for question_id in (first, second):
        row = await _question_state(session_factory, question_id)
        assert row.status == QuestionStatus.APPROVED
        assert row.needs_human_review is False


async def test_batch_empty_updates_is_a_noop(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update", headers=_auth_headers(token), json={"updates": []}
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"updatedCount": 0}
    assert (await _question_state(session_factory, target.id)).stem == target.stem


# ── 全有或全无：一条失败 → 整批不落库 ────────────────────────


async def test_batch_number_collision_is_409_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """第 0 条（合法）已经 flush 进事务，第 1 条题号撞车 → 409，**第 0 条也必须被撤掉**。

    ``extra.failedIndex`` 必须指向第 1 条（0 基下标），而不是笼统地报"批里有冲突"。
    """
    first, second, _ = seeded_questions.questions
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(first.id), "stem": "不该落库的题干"},
                {"questionId": str(second.id), "number": "1"},  # 与题 1 的题号撞车
            ]
        },
    )
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "duplicate_question_number"
    assert body["extra"]["failedIndex"] == 1
    assert body["extra"]["questionId"] == str(second.id)

    # 整批一行不落：第 0 条的题干与第 1 条的题号都还是原值。
    assert (await _question_state(session_factory, first.id)).stem == first.stem
    assert (await _question_state(session_factory, second.id)).number == "2"


async def test_batch_missing_question_id_is_404_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    first = seeded_questions.questions[0]
    missing = uuid4()
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(first.id), "stem": "不该落库"},
                {"questionId": str(missing), "stem": "幽灵题"},
            ]
        },
    )
    assert response.status_code == 404, response.text
    body = response.json()
    assert body["code"] == "not_found"
    assert body["extra"]["failedIndex"] == 1
    assert body["extra"]["questionId"] == str(missing)
    assert (await _question_state(session_factory, first.id)).stem == first.stem


async def test_batch_foreign_tenant_question_is_404_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    first = seeded_questions.questions[0]
    foreign = seeded_questions.other_question
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(first.id), "stem": "不该落库"},
                {"questionId": str(foreign.id), "stem": "越权"},
            ]
        },
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert response.json()["extra"]["failedIndex"] == 1

    assert (await _question_state(session_factory, first.id)).stem == first.stem
    assert (await _question_state(session_factory, foreign.id)).stem == "他校题目"


async def test_batch_foreign_tenant_tag_is_404_and_rolls_back_earlier_writes(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """第 0 条已把题干与标签都写进去，第 1 条用他租户标签 → 404；第 0 条的**标签也要回滚**。

    这是真正走到"外层 SAVEPOINT 撤销整批"的那条路径（``tagIds`` 校验在写入之前抛错）。
    """
    first, second, _ = seeded_questions.questions
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {
                    "questionId": str(first.id),
                    "stem": "不该落库的题干",
                    "tagIds": [str(seeded_tags.second)],
                },
                {"questionId": str(second.id), "tagIds": [str(seeded_tags.foreign)]},
            ]
        },
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert response.json()["extra"]["failedIndex"] == 1

    assert (await _question_state(session_factory, first.id)).stem == first.stem
    assert await _tag_ids_of(session_factory, first.id) == {seeded_tags.first}


# ── 形状校验：重复 id / 上限 ─────────────────────────────────


async def test_batch_duplicate_question_id_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """同一条请求里同一道题出现两次 → 422（不静默合并成"后一条覆盖前一条"）。"""
    first = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(first.id), "stem": "先改题干"},
                {"questionId": str(first.id), "answer": "B"},
            ]
        },
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "validation_failed"
    assert body["extra"]["questionIds"] == [str(first.id)]

    after = await _question_state(session_factory, first.id)
    assert after.stem == first.stem  # 一条都没应用
    assert after.answer == first.answer


async def test_batch_over_500_updates_is_422_not_truncated(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """501 条是 422，**不是**悄悄只处理前 500 条——静默截断会让教师以为整批都改好了。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    updates = [{"questionId": str(uuid4()), "stem": "x"} for _ in range(501)]
    response = await client.post(
        "/questions/batch-update", headers=_auth_headers(token), json={"updates": updates}
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_batch_rejects_unknown_field_in_an_item(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """每一条与单题请求体同款 ``extra="forbid"``——``confidence`` 不是可更新字段。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={
            "updates": [
                {"questionId": str(seeded_questions.questions[0].id), "confidence": 0.9}
            ]
        },
    )
    assert response.status_code == 422, response.text


async def test_batch_rejects_explicit_null_on_not_null_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={"updates": [{"questionId": str(seeded_questions.questions[0].id), "number": None}]},
    )
    assert response.status_code == 422, response.text


# ── tagIds 整组替换（批量下同样生效）────────────────────────


async def test_batch_tag_ids_replace_the_whole_set(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    first = seeded_questions.questions[0]
    assert await _tag_ids_of(session_factory, first.id) == {seeded_tags.first}
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        "/questions/batch-update",
        headers=_auth_headers(token),
        json={"updates": [{"questionId": str(first.id), "tagIds": [str(seeded_tags.second)]}]},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {"updatedCount": 1}
    assert await _tag_ids_of(session_factory, first.id) == {seeded_tags.second}


# ── 与单题 PATCH 的逐字段一致性 ──────────────────────────────


async def test_batch_and_single_patch_produce_the_same_row_state(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """同样的 fields 走单题与批量两条路径，数据库结果必须逐字段一致。

    共享 ``_apply_question_update()`` 的意义就在这里：两份实现迟早会在某个字段上分叉。
    """
    single_target, batch_target, _ = seeded_questions.questions
    fields: dict[str, object] = {
        "stem": "两条路径应得同一结果",
        "answer": "C",
        "analysis": "因为 C",
        "options": [{"key": "A", "content": "甲"}, {"key": "B", "content": "乙"}],
        "score": 3.5,
        "tagIds": [str(seeded_tags.second)],
        "status": "approved",
    }
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    headers = _auth_headers(token)

    single_response = await client.patch(
        f"/questions/{single_target.id}", headers=headers, json=fields
    )
    assert single_response.status_code == 200, single_response.text

    batch_response = await client.post(
        "/questions/batch-update",
        headers=headers,
        json={"updates": [{"questionId": str(batch_target.id), **fields}]},
    )
    assert batch_response.status_code == 200, batch_response.text

    # 快照只含"请求写过的字段 + 由它们派生的两位"（``answer_status`` 来自 R18、
    # ``needs_human_review`` 来自 status=approved）——``number`` 之类没在请求里的列两道题
    # 本来就不同，比它们证明不了共享实现的一致性。
    def _snapshot(row: Question, tag_ids: set[UUID]) -> tuple[object, ...]:
        return (
            row.stem,
            row.answer,
            row.analysis,
            row.options,
            float(row.score),
            row.status,
            row.needs_human_review,
            row.answer_status,
            tag_ids,
        )

    single_row = await _question_state(session_factory, single_target.id)
    batch_row = await _question_state(session_factory, batch_target.id)
    assert _snapshot(
        single_row, await _tag_ids_of(session_factory, single_target.id)
    ) == _snapshot(batch_row, await _tag_ids_of(session_factory, batch_target.id))
    assert batch_row.stem == "两条路径应得同一结果"
    assert batch_row.needs_human_review is False  # status=approved 的清标记两条路径都生效
