"""``PATCH /questions/{id}``、``POST /documents/{id}/questions`` 与 ``QuestionOut.tags`` ——

阶段 10「题目编辑 / 手动补题 / 题目标签」（docs/rebuild/10 §1.2，实施计划 §1.2）。

覆盖：局部更新的"其余字段不动"逐字段组断言/``status=approved`` 清 ``needs_human_review``
（其余状态不动它）/题号唯一性重校验（改号、挪节）与两条 409 路径（先查后改的预检 + 并发
窗口的 ``IntegrityError`` 翻译）/``tagIds`` 整集替换、清空、跨租户 404 且不半写/手动补题的
冻结默认值（``pending`` + ``needs_human_review=true`` + 空答案 ``missing``）/四端点跨租户或
跨文档一律 404。

**这些断言全部打库**（``session_factory`` 直查），不只看状态码——"没写入"这件事只有行状态
能证明。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import AnswerStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question, QuestionTag, Tag
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_api.routers import documents as documents_router
from jianti_api.routers import questions as questions_router
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


_BBOX = {"x": 1.0, "y": 2.0, "width": 3.0, "height": 4.0}


# ── 夹具与直查辅助 ───────────────────────────────────────────


class SeededTags(NamedTuple):
    """home 租户三个标签（第一个已挂到 ``questions[0]``）+ 一个他租户标签。"""

    first: UUID  # 标签A —— 已挂在 questions[0] 上
    second: UUID  # 标签B
    third: UUID  # 标签C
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
        third = Tag(tenant_id=seeded_teacher.home_tenant.id, name="标签C")
        foreign = Tag(tenant_id=seeded_teacher.other_tenant.id, name="他校标签")
        session.add_all([first, second, third, foreign])
        await session.flush()
        session.add(
            QuestionTag(
                tenant_id=seeded_teacher.home_tenant.id,
                question_id=seeded_questions.questions[0].id,
                tag_id=first.id,
            )
        )
        await session.commit()
        return SeededTags(
            first=first.id, second=second.id, third=third.id, foreign=foreign.id
        )


class SeededSecondSection(NamedTuple):
    """home 文档里的第二个分节，内含一道题号为 ``1`` 的题——挪节唯一性重校验要它。"""

    section: DocumentSection
    question: Question


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_second_section(
    session_factory: async_sessionmaker[AsyncSession], seeded_questions: SeededQuestions
) -> SeededSecondSection:
    async with session_factory() as session:
        section = DocumentSection(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            ordinal=2,
            label="第二节",
        )
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            section_id=section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="第二节的第一题",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
        )
        session.add(question)
        await session.commit()
        return SeededSecondSection(section=section, question=question)


@pytest_asyncio.fixture(loop_scope="session")
async def other_document_in_home_tenant(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> tuple[Document, DocumentSection]:
    """**同租户**的另一份文档 + 分节——用来证明 404 判的是"属于这份文档"，不只是"属于这个租户"。"""
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="同租户另一份卷",
            mime_type="application/pdf",
            page_count=1,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document.id,
            ordinal=1,
            label="别的文档的节",
        )
        session.add(section)
        await session.commit()
        return document, section


async def _question_state(
    session_factory: async_sessionmaker[AsyncSession], question_id: UUID
) -> Question:
    async with session_factory() as session:
        return (
            await session.execute(select(Question).where(Question.id == question_id))
        ).scalar_one()


async def _tag_ids_of(
    session_factory: async_sessionmaker[AsyncSession], question_id: UUID
) -> set[UUID]:
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(QuestionTag.tag_id).where(QuestionTag.question_id == question_id)
            )
        ).scalars()
        return set(rows)


# ── QuestionOut.tags（GET 两个读路径都要带，且不是 N+1）──────────


async def test_list_questions_carries_tags(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/questions", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    items = {item["id"]: item for item in response.json()["items"]}

    tagged = items[str(seeded_questions.questions[0].id)]
    assert tagged["tags"] == [{"id": str(seeded_tags.first), "name": "标签A", "source": "manual"}]

    # 没有标签的题是空列表，不是 null / 不是缺字段。
    untagged = items[str(seeded_questions.questions[1].id)]
    assert untagged["tags"] == []


async def test_get_question_carries_tags(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/questions/{seeded_questions.questions[0].id}", headers=_auth_headers(token)
    )
    assert response.status_code == 200, response.text
    assert response.json()["tags"] == [{"id": str(seeded_tags.first), "name": "标签A", "source": "manual"}]


# ── PATCH /questions/{id}：逐字段组的"其余不动" ────────────────


async def test_patch_number_only_leaves_other_fields_touched(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    before = await _question_state(session_factory, target.id)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"number": "9"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["number"] == "9"

    after = await _question_state(session_factory, target.id)
    assert after.number == "9"
    assert after.stem == before.stem
    assert after.type == before.type
    assert after.answer == before.answer
    assert after.analysis == before.analysis
    assert after.status == before.status
    assert after.needs_human_review == before.needs_human_review
    assert after.section_id == before.section_id
    assert float(after.score) == float(before.score)


async def test_patch_text_group_stem_and_analysis(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    before = await _question_state(session_factory, target.id)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"stem": "改过的题干", "analysis": "改过的解析"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["stem"] == "改过的题干"
    assert response.json()["analysis"] == "改过的解析"

    after = await _question_state(session_factory, target.id)
    assert after.stem == "改过的题干"
    assert after.analysis == "改过的解析"
    assert after.number == before.number
    assert after.type == before.type
    assert after.status == before.status


async def test_patch_answer_recomputes_answer_status_to_present(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """R18：请求体里出现 ``answer`` 就按"最终落库的文本"重算 ``answerStatus``。

    判定规则与 ``jianti_domains.ingestion.review.decide_review()`` 逐字一致——空/纯空白
    才是 ``missing``。方向一：原本空答案（``missing``）→ 填入 ``B`` → ``present``。
    """
    async with session_factory() as session:
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=seeded_questions.document.id,
            section_id=seeded_questions.questions[0].section_id,
            number="90",
            type=QuestionType.SINGLE,
            stem="还没填答案的题",
            answer="",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
            answer_status=AnswerStatus.MISSING,
        )
        session.add(question)
        await session.commit()
        question_id = question.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{question_id}", headers=_auth_headers(token), json={"answer": "B"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["answer"] == "B"
    assert response.json()["answerStatus"] == "present"

    after = await _question_state(session_factory, question_id)
    assert after.answer == "B"
    assert after.answer_status == AnswerStatus.PRESENT


async def test_patch_answer_recomputes_answer_status_to_missing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """方向二：把答案清成纯空白（不是空串也同判）→ ``missing``。"""
    async with session_factory() as session:
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=seeded_questions.document.id,
            section_id=seeded_questions.questions[0].section_id,
            number="91",
            type=QuestionType.SINGLE,
            stem="本来有答案的题",
            answer="A",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
            answer_status=AnswerStatus.PRESENT,
        )
        session.add(question)
        await session.commit()
        question_id = question.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{question_id}", headers=_auth_headers(token), json={"answer": "  \n "}
    )
    assert response.status_code == 200, response.text
    assert response.json()["answerStatus"] == "missing"

    after = await _question_state(session_factory, question_id)
    assert after.answer == "  \n "
    assert after.answer_status == AnswerStatus.MISSING


async def test_patch_without_answer_leaves_answer_status_alone(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """重算的触发条件是"``answer`` 在请求体里"，不是"这一行现在不自洽"。

    这里刻意造一行**不自洽**的数据（空答案 + ``present``）来钉住这一点：改题干不会顺手
    把它"修好"，重算只发生在教师真的动了答案的那次请求里。
    """
    async with session_factory() as session:
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=seeded_questions.document.id,
            section_id=seeded_questions.questions[0].section_id,
            number="92",
            type=QuestionType.SINGLE,
            stem="不自洽的旧行",
            answer="",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
            answer_status=AnswerStatus.PRESENT,
        )
        session.add(question)
        await session.commit()
        question_id = question.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{question_id}", headers=_auth_headers(token), json={"stem": "改题干不动答案"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["answerStatus"] == "present"

    after = await _question_state(session_factory, question_id)
    assert after.answer == ""
    assert after.answer_status == AnswerStatus.PRESENT


async def test_patch_type_and_score_group(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"type": "multiple", "score": 7.5},
    )
    assert response.status_code == 200, response.text
    assert response.json()["type"] == "multiple"
    assert response.json()["score"] == 7.5

    after = await _question_state(session_factory, target.id)
    assert after.type == QuestionType.MULTIPLE
    assert float(after.score) == 7.5
    assert after.number == "1"


async def test_patch_options_set_then_explicit_null_clears(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``options`` 是唯一可空的可编辑列——省略=不动、显式 ``null``=清空。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    set_response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"options": [{"key": "A", "content": "选项甲"}, {"key": "B", "content": "选项乙"}]},
    )
    assert set_response.status_code == 200, set_response.text
    assert set_response.json()["options"] == [
        {"key": "A", "content": "选项甲"},
        {"key": "B", "content": "选项乙"},
    ]
    after_set = await _question_state(session_factory, target.id)
    assert after_set.options == [
        {"key": "A", "content": "选项甲"},
        {"key": "B", "content": "选项乙"},
    ]

    # 省略 options 的另一组更新不动它。
    keep_response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"stem": "顺手改题干"}
    )
    assert keep_response.status_code == 200
    assert keep_response.json()["options"] == [
        {"key": "A", "content": "选项甲"},
        {"key": "B", "content": "选项乙"},
    ]
    assert (await _question_state(session_factory, target.id)).options is not None

    clear_response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"options": None}
    )
    assert clear_response.status_code == 200, clear_response.text
    assert clear_response.json()["options"] is None
    assert (await _question_state(session_factory, target.id)).options is None


async def test_patch_empty_body_is_a_noop(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    before = await _question_state(session_factory, target.id)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.patch(f"/questions/{target.id}", headers=_auth_headers(token), json={})
    assert response.status_code == 200, response.text

    after = await _question_state(session_factory, target.id)
    assert (after.number, after.stem, after.type, after.status) == (
        before.number,
        before.stem,
        before.type,
        before.status,
    )


async def test_patch_rejects_explicit_null_on_not_null_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}",
        headers=_auth_headers(token),
        json={"number": None},
    )
    assert response.status_code == 422


async def test_patch_rejects_unknown_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}",
        headers=_auth_headers(token),
        json={"confidence": 0.9},
    )
    assert response.status_code == 422


# ── status=approved 清 needs_human_review ────────────────────


async def test_patch_status_approved_clears_needs_human_review(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=seeded_questions.document.id,
            section_id=seeded_questions.questions[0].section_id,
            number="88",
            type=QuestionType.SINGLE,
            stem="待审题",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
            needs_human_review=True,
        )
        session.add(question)
        await session.commit()
        question_id = question.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{question_id}", headers=_auth_headers(token), json={"status": "approved"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "approved"
    assert response.json()["needsHumanReview"] is False

    after = await _question_state(session_factory, question_id)
    assert after.status == QuestionStatus.APPROVED
    assert after.needs_human_review is False


async def test_patch_other_status_leaves_needs_human_review_untouched(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """非 ``approved`` 的状态写入不动这个标记——哪怕它当前是 ``True``、且确实发生了状态迁移。"""
    async with session_factory() as session:
        question = Question(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=seeded_questions.document.id,
            section_id=seeded_questions.questions[0].section_id,
            number="89",
            type=QuestionType.SINGLE,
            stem="待审题二",
            page_number=1,
            bbox=_BBOX,
            status=QuestionStatus.PENDING,
            needs_human_review=True,
        )
        session.add(question)
        await session.commit()
        question_id = question.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{question_id}", headers=_auth_headers(token), json={"status": "needs_attention"}
    )
    assert response.status_code == 200, response.text

    after = await _question_state(session_factory, question_id)
    assert after.status == QuestionStatus.NEEDS_ATTENTION
    assert after.needs_human_review is True


# ── 题号唯一性：（改号 / 挪节）重校验 ──────────────────────────


async def test_patch_number_collision_is_409_duplicate(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """同节已有题号 2 → 把题 1 改成 2 撞唯一约束，409 且**什么都没写进去**。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"number": "2", "stem": "不该落库的题干"},
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_question_number"

    after = await _question_state(session_factory, target.id)
    assert after.number == "1"
    assert after.stem == target.stem


async def test_patch_number_to_its_own_value_is_ok(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """预检必须排除自己，否则"把题号重写成原值"会被自己挡住。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"number": "1"}
    )
    assert response.status_code == 200, response.text


async def test_patch_move_to_other_section_revalidates_uniqueness(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_second_section: SeededSecondSection,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """挪节要看**目标分节**里的题号：题 2 挪过去没事，题 1 挪过去撞第二节已有的 1。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    target_section_id = seeded_second_section.section.id

    moved = await client.patch(
        f"/questions/{seeded_questions.questions[1].id}",
        headers=_auth_headers(token),
        json={"sectionId": str(target_section_id)},
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["sectionId"] == str(target_section_id)
    after_move = await _question_state(session_factory, seeded_questions.questions[1].id)
    assert after_move.section_id == target_section_id
    assert after_move.number == "2"

    blocked = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}",
        headers=_auth_headers(token),
        json={"sectionId": str(target_section_id)},
    )
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["code"] == "duplicate_question_number"

    # 冲突的分节没被写进去——section 仍是原节。
    unchanged = await _question_state(session_factory, seeded_questions.questions[0].id)
    assert unchanged.section_id == seeded_questions.questions[0].section_id


async def test_patch_integrity_error_path_is_translated_to_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发窗口：预检说"没人占"、写下去仍撞唯一约束 → 必须翻译成 409，不能冒成 500。

    用"第一次调用返回 False、之后走真实现"的包装假装预检恰好落在那扇窗口里——这是
    在 HTTP 这一层能构造出的、真正走到 ``except IntegrityError`` 分支的唯一办法。
    """
    real = questions_router.question_number_taken
    calls = {"count": 0}

    async def _flaky(*args: Any, **kwargs: Any) -> bool:
        calls["count"] += 1
        if calls["count"] == 1:
            return False
        return await real(*args, **kwargs)

    monkeypatch.setattr(questions_router, "question_number_taken", _flaky)

    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"number": "2"}
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_question_number"
    assert calls["count"] >= 2
    assert (await _question_state(session_factory, target.id)).number == "1"


async def test_patch_move_to_section_of_another_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    other_document_in_home_tenant: tuple[Document, DocumentSection],
) -> None:
    """**同租户**另一份文档的分节——不校验就会把题挂到跨文档的无意义组合上。"""
    _, foreign_section = other_document_in_home_tenant
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}",
        headers=_auth_headers(token),
        json={"sectionId": str(foreign_section.id)},
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"


async def test_patch_move_to_foreign_tenant_section_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        foreign_section_id = (
            await session.execute(
                select(DocumentSection.id).where(
                    DocumentSection.document_id == seeded_questions.other_document.id
                )
            )
        ).scalar_one()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}",
        headers=_auth_headers(token),
        json={"sectionId": str(foreign_section_id)},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_patch_question_cross_tenant_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.other_question.id}",
        headers=_auth_headers(token),
        json={"stem": "越权"},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
    assert (await _question_state(session_factory, seeded_questions.other_question.id)).stem == "他校题目"


async def test_patch_missing_question_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(f"/questions/{uuid4()}", headers=_auth_headers(token), json={"stem": "x"})
    assert response.status_code == 404


async def test_patch_question_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}", json={"stem": "x"}
    )
    assert response.status_code == 401


# ── tagIds：整集替换 ─────────────────────────────────────────


async def test_patch_tag_ids_replaces_the_whole_set(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """原挂"标签A"，改成 [B, C] → A 被摘掉、B/C 挂上（不是追加）。"""
    target = seeded_questions.questions[0]
    assert await _tag_ids_of(session_factory, target.id) == {seeded_tags.first}

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"tagIds": [str(seeded_tags.second), str(seeded_tags.third)]},
    )
    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()["tags"]] == ["标签B", "标签C"]
    assert await _tag_ids_of(session_factory, target.id) == {
        seeded_tags.second,
        seeded_tags.third,
    }


async def test_patch_empty_tag_ids_clears_the_set(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"tagIds": []}
    )
    assert response.status_code == 200, response.text
    assert response.json()["tags"] == []
    assert await _tag_ids_of(session_factory, target.id) == set()


async def test_patch_omitted_tag_ids_leaves_tags_alone(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}", headers=_auth_headers(token), json={"stem": "改题干不改标签"}
    )
    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()["tags"]] == ["标签A"]
    assert await _tag_ids_of(session_factory, target.id) == {seeded_tags.first}


async def test_patch_duplicate_tag_ids_are_deduped(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """客户端传重复 id 不该在 ``question_tags`` 的复合主键上撞车。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"tagIds": [str(seeded_tags.second), str(seeded_tags.second)]},
    )
    assert response.status_code == 200, response.text
    assert [tag["name"] for tag in response.json()["tags"]] == ["标签B"]
    assert await _tag_ids_of(session_factory, target.id) == {seeded_tags.second}


async def test_patch_foreign_tenant_tag_id_is_404_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_tags: SeededTags,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """他租户的标签 id 一律 404（不是 403），且**不静默丢弃**、不半写。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}",
        headers=_auth_headers(token),
        json={"stem": "不该落库", "tagIds": [str(seeded_tags.second), str(seeded_tags.foreign)]},
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"

    assert await _tag_ids_of(session_factory, target.id) == {seeded_tags.first}
    assert (await _question_state(session_factory, target.id)).stem == target.stem


# ── POST /documents/{id}/questions：手动补题 ─────────────────


def _manual_body(section_id: UUID, *, number: str = "4", **overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "sectionId": str(section_id),
        "number": number,
        "type": "single",
        "stem": "手填的题干",
        "pageNumber": 1,
        "bbox": _BBOX,
    }
    body.update(overrides)
    return body


async def test_manual_insert_defaults_are_frozen(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """冻结默认值：``pending`` + ``needsHumanReview=true`` + 空答案 → ``answerStatus=missing``。"""
    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(section_id),
    )
    assert response.status_code == 201, response.text
    body = response.json()

    assert body["documentId"] == str(seeded_questions.document.id)
    assert body["sectionId"] == str(section_id)
    assert body["number"] == "4"
    assert body["type"] == "single"
    assert body["stem"] == "手填的题干"
    assert body["pageNumber"] == 1
    assert body["bbox"] == _BBOX
    assert body["status"] == "pending"
    assert body["needsHumanReview"] is True
    assert body["answer"] == ""
    assert body["analysis"] == ""
    assert body["answerStatus"] == "missing"
    assert body["visibility"] == "private"
    assert float(body["score"]) == 0.0
    assert float(body["confidence"]) == 0.0
    assert body["options"] is None
    assert body["tags"] == []

    row = await _question_state(session_factory, UUID(body["id"]))
    assert row.tenant_id == seeded_teacher.home_tenant.id
    assert row.status == QuestionStatus.PENDING
    assert row.needs_human_review is True
    assert row.answer_status == AnswerStatus.MISSING
    assert row.confidence == 0.0
    assert row.bbox == _BBOX


async def test_manual_insert_non_empty_answer_is_present(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(
            section_id,
            answer="B",
            analysis="因为 B 对",
            options=[{"key": "A", "content": "甲"}, {"key": "B", "content": "乙"}],
            score=3.0,
        ),
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["answerStatus"] == "present"
    assert float(body["score"]) == 3.0
    assert body["options"] == [{"key": "A", "content": "甲"}, {"key": "B", "content": "乙"}]

    row = await _question_state(session_factory, UUID(body["id"]))
    assert row.answer_status == AnswerStatus.PRESENT
    assert row.analysis == "因为 B 对"


async def test_manual_insert_whitespace_answer_is_missing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """纯空白与空串同判（``decide_review()`` 用的是 ``answer.strip()``）。"""
    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(section_id, answer="   \n "),
    )
    assert response.status_code == 201, response.text
    assert response.json()["answerStatus"] == "missing"


async def test_manual_insert_duplicate_number_is_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(section_id, number="2"),
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_question_number"

    async with session_factory() as session:
        count = len(
            (
                await session.execute(
                    select(Question.id).where(
                        Question.document_id == seeded_questions.document.id,
                        Question.number == "2",
                    )
                )
            )
            .scalars()
            .all()
        )
    assert count == 1


async def test_manual_insert_integrity_error_path_is_translated_to_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发窗口的兜底：预检失效时撞唯一约束，仍必须是 409（与 ``create_document`` 同款）。

    ``documents.py`` 是把 ``question_number_taken`` 直接 import 进自己命名空间的，所以补丁
    要打在 ``documents_router`` 上才起作用；包装的是 ``questions`` 里那个原始实现（同一个
    函数对象，mypy 只认 ``questions`` 模块把它显式定义出来了）。
    """
    real = questions_router.question_number_taken
    calls = {"count": 0}

    async def _flaky(*args: Any, **kwargs: Any) -> bool:
        calls["count"] += 1
        if calls["count"] == 1:
            return False
        return await real(*args, **kwargs)

    monkeypatch.setattr(documents_router, "question_number_taken", _flaky)

    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(section_id, number="1"),
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_question_number"
    assert calls["count"] >= 2

    async with session_factory() as session:
        count = len(
            (
                await session.execute(
                    select(Question.id).where(
                        Question.document_id == seeded_questions.document.id,
                        Question.number == "1",
                    )
                )
            )
            .scalars()
            .all()
        )
    assert count == 1


async def test_manual_insert_numbers_are_per_section(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_second_section: SeededSecondSection,
) -> None:
    """唯一性判的是 ``(document_id, section_id, number)``：同号在不同节里可以并存。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(seeded_second_section.section.id, number="2"),
    )
    assert response.status_code == 201, response.text
    assert response.json()["sectionId"] == str(seeded_second_section.section.id)


async def test_manual_insert_cross_tenant_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        foreign_section_id = (
            await session.execute(
                select(DocumentSection.id).where(
                    DocumentSection.document_id == seeded_questions.other_document.id
                )
            )
        ).scalar_one()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.other_document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(foreign_section_id),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_manual_insert_section_of_another_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    other_document_in_home_tenant: tuple[Document, DocumentSection],
) -> None:
    _, foreign_section = other_document_in_home_tenant
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(foreign_section.id),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_manual_insert_foreign_tenant_section_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        foreign_section_id = (
            await session.execute(
                select(DocumentSection.id).where(
                    DocumentSection.document_id == seeded_questions.other_document.id
                )
            )
        ).scalar_one()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(foreign_section_id),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_manual_insert_page_number_must_be_positive(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(section_id, pageNumber=0),
    )
    assert response.status_code == 422


async def test_manual_insert_rejects_unknown_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """``status``/``needsHumanReview`` 是服务端冻结的，不接受客户端指定。"""
    section_id = seeded_questions.questions[0].section_id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth_headers(token),
        json=_manual_body(section_id, status="approved"),
    )
    assert response.status_code == 422


async def test_manual_insert_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        json=_manual_body(uuid4()),
    )
    assert response.status_code == 401
