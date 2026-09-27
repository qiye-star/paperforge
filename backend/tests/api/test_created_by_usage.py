"""「模型用量没有变化」回归：上传者必须记到 ``documents.created_by``。

识题 / 分类调用跑在 worker 里，worker 没有登录用户，``MeteredModel`` 的 ``TenantContext.user_id`` 取
``documents.created_by``（``jianti_worker.tasks.extraction::_build_model``）；教师在「模型用量」页只看得到
``usage_records.user_id`` 是自己的记录（``jianti_domains.billing.access.usage_visibility``）。
``POST /documents`` 以前不填 ``created_by`` → worker 写出的用量 ``user_id`` 为空 →
教师页上识题花的钱永远不出现，只有连通测试（走 API、带登录用户）在涨。
手动补题的 ``questions.created_by`` 是同一类遗漏，一并钉住。
"""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.ingestion import Document
from jianti_domains.model_calls import ModelProfileScope, UsagePurpose
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher

MONTH = "2026-03"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _create_document(client: AsyncClient, token: str, *, checksum: str) -> UUID:
    response = await client.post(
        "/documents",
        headers=_auth(token),
        json={"name": "2021答案.pdf", "pageCount": 20, "checksum": checksum},
    )
    assert response.status_code == 200, response.text
    return UUID(str(response.json()["documentId"]))


async def test_create_document_records_the_uploader_as_creator(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    document_id = await _create_document(
        client, mint_token(sub=seeded_teacher.user.casdoor_id), checksum="c" * 64
    )
    async with session_factory() as session:
        document = (await session.execute(select(Document).where(Document.id == document_id))).scalar_one()
    assert document.created_by == seeded_teacher.user.id


async def test_worker_usage_attributed_through_created_by_shows_on_the_teachers_summary(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """整条链：上传 → worker 按 ``documents.created_by`` 记用量 → 教师的 ``/usage/summary`` 里看得到。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    document_id = await _create_document(client, token, checksum="d" * 64)
    async with session_factory() as session:
        document = (await session.execute(select(Document).where(Document.id == document_id))).scalar_one()
        # worker 写用量时 ``UsageRecordDraft.user_id = ctx.user_id = documents.created_by``——
        # 这里直接按那条规则落一行。
        session.add(
            UsageRecord(
                tenant_id=document.tenant_id,
                user_id=document.created_by,
                model_profile_id=None,
                scope=ModelProfileScope.PERSONAL,
                purpose=UsagePurpose.PAGE_EXTRACTION,
                provider="openai-chat-completions",
                model="vision-a",
                document_id=document.id,
                page_number=None,
                page_count=20,
                input_tokens=17000,
                output_tokens=3000,
                cached_input_tokens=0,
                cached_output_tokens=0,
                cost_cny=Decimal("0.03"),
                created_at=datetime(2026, 3, 5, 2, 0, tzinfo=UTC),
            )
        )
        await session.commit()

    response = await client.get(f"/usage/summary?month={MONTH}", headers=_auth(token))
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    assert body["totals"]["costCny"] == 0.03
    assert body["totals"]["totalTokens"] == 20000


async def test_manual_insert_records_the_teacher_as_creator(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/questions",
        headers=_auth(mint_token(sub=seeded_teacher.user.casdoor_id)),
        json={
            "sectionId": str(seeded_questions.questions[0].section_id),
            "number": "4",
            "type": "single",
            "stem": "手填的题干",
            "pageNumber": 1,
            "bbox": {"x": 10, "y": 10, "width": 30, "height": 20},
        },
    )
    assert response.status_code == 201, response.text
    async with session_factory() as session:
        question = (
            await session.execute(select(Question).where(Question.id == UUID(response.json()["id"])))
        ).scalar_one()
    assert question.created_by == seeded_teacher.user.id
