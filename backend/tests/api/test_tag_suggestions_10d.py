"""「AI 建议」标签的采纳/忽略与「学科待确认」（docs/rebuild/10d §四，决策 28/30）。

- 审核组合带出 ``tagSuggestions``（按置信度降序）与节的 ``subjectNeedsReview``；
  ``ai`` 来源的标签带 ``source``；
- 采纳：挂到题上、来源 ``manual``、建议删掉；题上已有同名标签时幂等；
- 忽略：只删建议，204；
- 挂在别的题上 / 不存在的建议 id → 404（查询同时带题目与租户谓词）；
- 教师 PATCH 节学科 → ``subjectNeedsReview`` 清掉；只改节名不清。
"""

from __future__ import annotations

from typing import Any, NamedTuple, cast
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus, QuestionStatus, QuestionType, TagSource
from jianti_adapters.db.models.bank import Question, QuestionTag, QuestionTagSuggestion, Tag
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from tests.api.conftest import MintTokenFn, SeededTeacher


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class SeededSuggestions(NamedTuple):
    document_id: UUID
    section_id: UUID
    question_id: UUID
    other_question_id: UUID
    high: UUID
    low: UUID
    already_tagged: UUID


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_suggestions(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> SeededSuggestions:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="标签样卷",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.REVIEWING,
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=home,
            document_id=document.id,
            ordinal=1,
            label="第2节（结构推断）",
            subject="科学",
            subject_needs_review=True,
            is_question_section=True,
        )
        session.add(section)
        await session.flush()

        def _question(number: str) -> Question:
            return Question(
                tenant_id=home,
                document_id=document.id,
                section_id=section.id,
                number=number,
                type=QuestionType.SINGLE,
                stem=f"题目 {number}",
                page_number=1,
                bbox={},
                status=QuestionStatus.PENDING,
                needs_human_review=True,
                confidence=0.9,
            )

        question, other = _question("1"), _question("2")
        session.add_all([question, other])
        await session.flush()
        ai_tag = Tag(tenant_id=home, name="文言文阅读")
        session.add(ai_tag)
        await session.flush()
        session.add(
            QuestionTag(tenant_id=home, question_id=question.id, tag_id=ai_tag.id, source=TagSource.AI)
        )
        high = QuestionTagSuggestion(
            tenant_id=home, question_id=question.id, name="古诗词鉴赏", confidence=0.6, reason="诗句"
        )
        low = QuestionTagSuggestion(
            tenant_id=home, question_id=question.id, name="名著阅读", confidence=0.3, reason=""
        )
        already = QuestionTagSuggestion(
            tenant_id=home, question_id=question.id, name="文言文阅读", confidence=0.5, reason="重复"
        )
        session.add_all([high, low, already])
        await session.commit()
        return SeededSuggestions(
            document_id=document.id,
            section_id=section.id,
            question_id=question.id,
            other_question_id=other.id,
            high=high.id,
            low=low.id,
            already_tagged=already.id,
        )


async def _review_question(client: AsyncClient, token: str, seeded: SeededSuggestions) -> dict[str, Any]:
    response = await client.get(f"/documents/{seeded.document_id}/review", headers=_auth(token))
    assert response.status_code == 200, response.text
    body = cast(dict[str, Any], response.json())
    return next(
        q for section in body["sections"] for q in section["questions"] if q["id"] == str(seeded.question_id)
    )


async def test_review_carries_suggestions_sorted_and_the_ai_tag_source(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_suggestions: SeededSuggestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    question = await _review_question(client, token, seeded_suggestions)
    assert [(s["name"], s["confidence"]) for s in question["tagSuggestions"]] == [
        ("古诗词鉴赏", 0.6),
        ("文言文阅读", 0.5),
        ("名著阅读", 0.3),
    ]
    assert [(t["name"], t["source"]) for t in question["tags"]] == [("文言文阅读", "ai")]


async def test_accepting_a_suggestion_attaches_it_as_manual_and_removes_it(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_suggestions: SeededSuggestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    qid = seeded_suggestions.question_id
    response = await client.post(
        f"/questions/{qid}/tag-suggestions/{seeded_suggestions.high}/accept", headers=_auth(token)
    )
    assert response.status_code == 200, response.text
    assert sorted((t["name"], t["source"]) for t in response.json()) == [
        ("古诗词鉴赏", "manual"),
        ("文言文阅读", "ai"),
    ]

    # 题上已有同名标签：幂等，只删建议，已有配对的来源不变。
    response = await client.post(
        f"/questions/{qid}/tag-suggestions/{seeded_suggestions.already_tagged}/accept", headers=_auth(token)
    )
    assert response.status_code == 200, response.text
    assert ("文言文阅读", "ai") in [(t["name"], t["source"]) for t in response.json()]

    question = await _review_question(client, token, seeded_suggestions)
    assert [s["name"] for s in question["tagSuggestions"]] == ["名著阅读"]


async def test_dismissing_a_suggestion_only_removes_it(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_suggestions: SeededSuggestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    qid = seeded_suggestions.question_id
    response = await client.delete(
        f"/questions/{qid}/tag-suggestions/{seeded_suggestions.low}", headers=_auth(token)
    )
    assert response.status_code == 204, response.text
    question = await _review_question(client, token, seeded_suggestions)
    assert "名著阅读" not in [s["name"] for s in question["tagSuggestions"]]
    assert [t["name"] for t in question["tags"]] == ["文言文阅读"]


async def test_suggestion_of_another_question_or_unknown_id_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_suggestions: SeededSuggestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    other = seeded_suggestions.other_question_id
    wrong_question = await client.post(
        f"/questions/{other}/tag-suggestions/{seeded_suggestions.high}/accept", headers=_auth(token)
    )
    unknown = await client.delete(
        f"/questions/{seeded_suggestions.question_id}/tag-suggestions/{uuid4()}", headers=_auth(token)
    )
    assert [r.status_code for r in (wrong_question, unknown)] == [404, 404]


async def test_patching_the_section_subject_clears_the_review_flag(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_suggestions: SeededSuggestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    url = f"/documents/{seeded_suggestions.document_id}/sections/{seeded_suggestions.section_id}"
    renamed = await client.patch(url, json={"label": "语文部分"}, headers=_auth(token))
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["subjectNeedsReview"] is True  # 只改节名不算确认学科

    confirmed = await client.patch(url, json={"subject": "语文"}, headers=_auth(token))
    assert confirmed.status_code == 200, confirmed.text
    assert (confirmed.json()["subject"], confirmed.json()["subjectNeedsReview"]) == ("语文", False)
