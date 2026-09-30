"""10f §四 同一道题合并显示（决策 42）与 §五 来源（决策 43）的 HTTP 层。

每份文档都走真实的 ``POST /documents/{id}/approve``（合并发生在入库的同一事务里）。内存 SQLite 没开外键，
「删掉主版本所在文档」的级联与 RESTRICT 兜底落在 ``tests/integration/test_question_merge_10f.py``。
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AnswerStatus,
    DocumentStatus,
    ExtractionRunStatus,
    QuestionStatus,
    QuestionType,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.ingestion import Document, DocumentSection, ExtractionRun, Page
from tests.api.conftest import MintTokenFn, SeededTeacher

_BBOX = {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}
_OPTIONS = [{"key": "A", "content": "团结就是力量"}, {"key": "B", "content": "三思而后行"}]
_STEM_1 = "下列说法与漫画《过沟》的寓意最接近的一项是（    ）"
_STEM_2 = "根据短文内容，作者写这篇文章的主要目的是（    ）"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@dataclass
class Q:
    number: str
    stem: str
    answer: str = "A"
    analysis: str = ""
    status: QuestionStatus = QuestionStatus.APPROVED
    options: list[dict[str, str]] = field(default_factory=lambda: list(_OPTIONS))
    type: QuestionType = QuestionType.SINGLE


_COUNTER = {"minutes": 0}


async def _seed(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    tenant_id: UUID,
    owner_id: UUID,
    name: str,
    questions: Sequence[Q],
) -> dict[str, UUID]:
    """一份就绪（1 页、识别完）的待审核文档，返回 ``{题号: 题目 id}``（另有 ``"document"`` 键）。"""
    _COUNTER["minutes"] += 1
    created = datetime(2026, 9, 27, 2, 0, tzinfo=UTC) + timedelta(minutes=_COUNTER["minutes"])
    document_id, section_id = uuid4(), uuid4()
    ids: dict[str, UUID] = {"document": document_id}
    async with session_factory() as session:
        session.add(
            Document(
                id=document_id,
                tenant_id=tenant_id,
                created_by=owner_id,
                name=name,
                mime_type="application/pdf",
                page_count=1,
                status=DocumentStatus.REVIEWING,
                created_at=created,
            )
        )
        session.add(
            DocumentSection(
                id=section_id, tenant_id=tenant_id, document_id=document_id, ordinal=1, label="数学部分"
            )
        )
        await session.flush()
        for offset, spec in enumerate(questions):
            question_id = uuid4()
            ids[spec.number] = question_id
            session.add(
                Question(
                    id=question_id,
                    tenant_id=tenant_id,
                    document_id=document_id,
                    section_id=section_id,
                    created_by=owner_id,
                    number=spec.number,
                    type=spec.type,
                    stem=spec.stem,
                    options=spec.options,
                    answer=spec.answer,
                    analysis=spec.analysis,
                    answer_status=AnswerStatus.PRESENT if spec.answer.strip() else AnswerStatus.MISSING,
                    page_number=1,
                    bbox=_BBOX,
                    status=spec.status,
                    created_at=created + timedelta(seconds=offset),
                )
            )
        session.add(
            Page(
                tenant_id=tenant_id,
                document_id=document_id,
                page_number=1,
                storage_key=f"documents/{document_id}/pages/0001-{'a' * 64}.png",
                width=800,
                height=600,
            )
        )
        session.add(
            ExtractionRun(
                tenant_id=tenant_id,
                document_id=document_id,
                page_number=1,
                provider="openai",
                model="gpt-vision-test",
                status=ExtractionRunStatus.COMPLETE,
            )
        )
        await session.commit()
    return ids


async def _approve(client: AsyncClient, token: str, document_id: UUID) -> None:
    response = await client.post(f"/documents/{document_id}/approve", headers=_auth(token))
    assert response.status_code == 200, response.text


async def _cards(client: AsyncClient, token: str, **params: str) -> list[dict[str, Any]]:
    response = await client.get("/questions", headers=_auth(token), params={"pageSize": "100", **params})
    assert response.status_code == 200, response.text
    return list(response.json()["items"])


def _card(cards: list[dict[str, Any]], question_id: UUID) -> dict[str, Any]:
    return next(card for card in cards if card["id"] == str(question_id))


async def _review_questions(client: AsyncClient, token: str, document_id: UUID) -> dict[str, dict[str, Any]]:
    response = await client.get(f"/documents/{document_id}/review", headers=_auth(token))
    assert response.status_code == 200, response.text
    return {q["number"]: q for section in response.json()["sections"] for q in section["questions"]}


Seeder = Callable[..., Awaitable[dict[str, UUID]]]


@pytest.fixture
def seed(session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher) -> Seeder:
    """``_seed`` 绑定到 ``seeded_teacher`` 的租户；上传者默认是这位老师。"""

    async def _run(name: str, questions: Sequence[Q], *, owner_id: UUID | None = None) -> dict[str, UUID]:
        return await _seed(
            session_factory,
            tenant_id=seeded_teacher.home_tenant.id,
            owner_id=owner_id or seeded_teacher.user.id,
            name=name,
            questions=questions,
        )

    return _run


def _two_questions() -> list[Q]:
    return [Q("1", _STEM_1, answer="A"), Q("2", _STEM_2, answer="B"), Q("3", "___________")]


async def test_a_copy_merges_into_the_existing_cards_and_lists_both_sources(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    first = await seed("2021答案.pdf", _two_questions())
    await _approve(client, token, first["document"])
    copy = await seed("2021答案.pdf", _two_questions())

    # 入库之前：审核台就能看到哪些题会合并、合并到哪一份。
    review = await _review_questions(client, token, copy["document"])
    target = review["1"]["mergeTarget"]
    assert target["questionId"] == str(first["1"])
    assert target["displayAfterMerge"] == "existing"
    assert target["hasAnswer"] is True
    assert target["source"]["documentId"] == str(first["document"])
    assert target["source"]["sectionLabel"] == "数学部分"
    assert review["2"]["mergeTarget"]["questionId"] == str(first["2"])
    assert review["3"]["mergeTarget"] is None  # 题干只有下划线，不参与合并
    assert review["1"]["merge"] is None

    await _approve(client, token, copy["document"])

    cards = await _cards(client, token)
    assert len(cards) == 4  # 第 1、2 题各一张卡；第 3 题两份各自一张
    merged = _card(cards, first["1"])
    assert merged["merge"]["isMain"] is True
    assert merged["merge"]["answersDisagree"] is False
    sources = merged["sources"]
    assert [s["questionId"] for s in sources] == [str(first["1"]), str(copy["1"])]  # 主版本在前
    assert [s["documentName"] for s in sources] == ["2021答案.pdf", "2021答案.pdf"]
    assert sources[0]["uploadedAt"] != sources[1]["uploadedAt"]  # 同名副本靠上传时间分开
    expected = {first["1"], first["2"], first["3"], copy["3"]}
    assert {card["id"] for card in cards} == {str(question_id) for question_id in expected}

    # 非主版本照样取得到，``merge.isMain`` 为假；入库后的审核台看 ``merge`` 而不是 ``mergeTarget``。
    detail = await client.get(f"/questions/{copy['1']}", headers=_auth(token))
    assert detail.json()["merge"]["isMain"] is False
    assert detail.json()["merge"]["mainQuestionId"] == str(first["1"])
    after = await _review_questions(client, token, copy["document"])
    assert after["1"]["mergeTarget"] is None
    assert after["1"]["merge"]["groupId"] == merged["merge"]["groupId"]

    # 「来源」筛选：卡片的任一来源是这份文档就算命中。
    by_copy = await _cards(client, token, documentId=str(copy["document"]))
    assert {card["id"] for card in by_copy} == {str(first["1"]), str(first["2"]), str(copy["3"])}


async def test_answer_paper_after_question_paper_becomes_the_card_until_a_main_is_pinned(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    paper = await seed("2021试卷.pdf", [Q("1", _STEM_1, answer="")])
    await _approve(client, token, paper["document"])
    answers = await seed("2021答案.pdf", [Q("1", _STEM_1, answer="A", analysis="寓意是团结")])

    review = await _review_questions(client, token, answers["document"])
    assert review["1"]["mergeTarget"]["displayAfterMerge"] == "this"
    assert review["1"]["mergeTarget"]["hasAnswer"] is False

    await _approve(client, token, answers["document"])
    cards = await _cards(client, token)
    assert [card["id"] for card in cards] == [str(answers["1"])]  # 卡片改为显示有答案的那份
    assert [s["questionId"] for s in cards[0]["sources"]] == [str(answers["1"]), str(paper["1"])]

    pinned = await client.post(f"/questions/{paper['1']}/merge/main", headers=_auth(token))
    assert pinned.status_code == 200, pinned.text
    assert pinned.json()["merge"] == {**pinned.json()["merge"], "isMain": True, "pinned": True}

    # 教师指定过主版本：又来一份有答案的，也不自动换。
    third = await seed("2021答案(另存).pdf", [Q("1", _STEM_1, answer="A")])
    await _approve(client, token, third["document"])
    cards = await _cards(client, token)
    assert [card["id"] for card in cards] == [str(paper["1"])]
    assert len(cards[0]["sources"]) == 3


async def test_single_on_the_question_paper_merges_with_multiple_on_the_answer_paper(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    """指纹 v2：纯试卷没有答案，模型判单选；答案卷答案是「AC」，模型判多选——同一道题。

    合并后卡片显示答案卷那份。
    """
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    paper = await seed("2021试卷.pdf", [Q("1", _STEM_1, answer="", type=QuestionType.SINGLE)])
    await _approve(client, token, paper["document"])
    answers = await seed("2021答案.pdf", [Q("1", _STEM_1, answer="AC", type=QuestionType.MULTIPLE)])
    await _approve(client, token, answers["document"])

    cards = await _cards(client, token)
    assert [card["id"] for card in cards] == [str(answers["1"])]
    assert cards[0]["type"] == "multiple"
    assert len(cards[0]["sources"]) == 2


async def test_not_the_same_question_before_approval_keeps_it_separate(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    first = await seed("a.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, first["document"])
    other = await seed("b.pdf", [Q("1", _STEM_1)])

    response = await client.post(f"/questions/{other['1']}/merge/opt-out", headers=_auth(token))
    assert response.status_code == 200, response.text
    assert response.json()["mergeOptOut"] is True
    again = await client.post(f"/questions/{other['1']}/merge/opt-out", headers=_auth(token))
    assert again.status_code == 200  # 幂等
    review = await _review_questions(client, token, other["document"])
    assert review["1"]["mergeTarget"] is None
    assert review["1"]["mergeOptOut"] is True

    await _approve(client, token, other["document"])
    assert len(await _cards(client, token)) == 2


async def test_split_after_merge_and_later_copies_merge_with_the_one_that_was_not_split(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    a = await seed("a.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, a["document"])
    b = await seed("b.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, b["document"])
    assert len(await _cards(client, token)) == 1

    split = await client.post(f"/questions/{a['1']}/merge/opt-out", headers=_auth(token))  # 拆开主版本
    assert split.status_code == 200
    assert split.json()["merge"] is None
    cards = await _cards(client, token)
    assert {card["id"] for card in cards} == {str(a["1"]), str(b["1"])}
    assert all(card["merge"] is None for card in cards)  # 只剩一道就解散

    c = await seed("c.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, c["document"])
    cards = await _cards(client, token)
    assert len(cards) == 2
    merged = next(card for card in cards if card["merge"] is not None)
    assert {s["questionId"] for s in merged["sources"]} == {str(b["1"]), str(c["1"])}


async def test_unapproving_leaves_the_group_and_reapproving_rejoins(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    a = await seed("a.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, a["document"])
    b = await seed("b.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, b["document"])

    pending = await client.patch(f"/questions/{a['1']}", headers=_auth(token), json={"status": "pending"})
    assert pending.status_code == 200, pending.text
    assert pending.json()["merge"] is None
    assert (await client.get(f"/questions/{b['1']}", headers=_auth(token))).json()["merge"] is None

    # 文档已入库，这道题再次通过就在这一刻进入题库、重新合并（走批量端点，同一处实现）。
    batch = await client.post(
        "/questions/batch-update",
        headers=_auth(token),
        json={"updates": [{"questionId": str(a["1"]), "status": "approved"}]},
    )
    assert batch.status_code == 200, batch.text
    assert (await client.get(f"/questions/{a['1']}", headers=_auth(token))).json()["merge"] is not None


async def test_repeated_fingerprints_inside_a_document_and_other_teachers_never_merge(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    twins = [Q("1", _STEM_1), Q("5", _STEM_1), Q("6", _STEM_2)]
    a = await seed("a.pdf", twins)
    await _approve(client, token, a["document"])
    b = await seed("b.pdf", twins)
    review = await _review_questions(client, token, b["document"])
    assert review["1"]["mergeTarget"] is None  # 同一份文档里指纹撞了：分不开，都不参与
    assert review["5"]["mergeTarget"] is None
    assert review["6"]["mergeTarget"] is not None
    await _approve(client, token, b["document"])
    assert len(await _cards(client, token)) == 5

    # 同校另一位老师导入同一份卷：不和第一位老师的题合并。
    colleague = mint_token(sub=seeded_second_teacher.casdoor_id)
    theirs = await seed("c.pdf", [Q("6", _STEM_2)], owner_id=seeded_second_teacher.id)
    await _approve(client, colleague, theirs["document"])
    # 用同事自己的令牌读：老师 A 已经读不到同事的私人题（A5b 可见性收紧，404）。
    assert (await client.get(f"/questions/{theirs['6']}", headers=_auth(token))).status_code == 404
    detail = await client.get(f"/questions/{theirs['6']}", headers=_auth(colleague))
    assert detail.json()["merge"] is None


async def test_merge_endpoints_reject_unmerged_and_foreign_questions(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    lone = await seed("a.pdf", [Q("1", _STEM_1)])
    await _approve(client, token, lone["document"])

    not_merged = await client.post(f"/questions/{lone['1']}/merge/main", headers=_auth(token))
    assert not_merged.status_code == 409
    assert not_merged.json()["code"] == "conflict"
    for path in ("opt-out", "main"):
        missing = await client.post(f"/questions/{uuid4()}/merge/{path}", headers=_auth(token))
        assert missing.status_code == 404


async def test_answers_disagree_is_flagged_on_the_card(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seed: Seeder,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    a = await seed("a.pdf", [Q("1", _STEM_1, answer="A")])
    await _approve(client, token, a["document"])
    b = await seed("b.pdf", [Q("1", _STEM_1, answer="B")])
    await _approve(client, token, b["document"])

    card = (await _cards(client, token))[0]
    assert card["merge"]["answersDisagree"] is True
    assert [s["hasAnswer"] for s in card["sources"]] == [True, True]
