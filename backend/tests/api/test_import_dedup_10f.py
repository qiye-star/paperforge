"""10f 导入查重：注册时的同名拦截（§二，决策 40）与第一次入队时的整卷内容查重（§三，决策 41）。"""

from __future__ import annotations

from typing import Any
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus
from jianti_adapters.db.models.ingestion import Document, DocumentJob, Page
from jianti_api.deps import task_queue
from jianti_api.main import app
from jianti_domains.ingestion.document_dedup import page_fingerprint
from tests.api._fake_progress import FakeTaskQueue
from tests.api.conftest import MintTokenFn, SeededTeacher, seeded_uploader_id


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(autouse=True)
def _override_task_queue() -> Any:
    app.dependency_overrides[task_queue] = lambda: FakeTaskQueue()
    yield
    app.dependency_overrides.pop(task_queue, None)


async def _register(
    client: AsyncClient, token: str, *, name: str, checksum: str, **extra: object
) -> Any:
    return await client.post(
        "/documents",
        headers=_auth(token),
        json={"name": name, "pageCount": 4, "checksum": checksum, **extra},
    )


async def _document_count(session_factory: async_sessionmaker[AsyncSession]) -> int:
    async with session_factory() as session:
        return int((await session.execute(select(func.count()).select_from(Document))).scalar_one())


# ── §二 同名拦截 ─────────────────────────────────────────────────────────────


async def test_same_name_is_rejected_without_creating_a_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    first = await _register(client, token, name="2021答案.pdf", checksum="a" * 64)
    assert first.status_code == 200, first.text
    before = await _document_count(session_factory)

    response = await _register(client, token, name="2021答案.pdf", checksum="b" * 64)

    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "duplicate_document_name"
    assert body["detail"] == "该文档已上传"
    extra = body["extra"]
    assert extra["existingDocumentId"] == first.json()["documentId"]
    assert extra["existingName"] == "2021答案.pdf"
    assert extra["existingStatus"] == "uploading"
    assert extra["existingCreatedAt"]
    assert extra["sameNameCount"] == 1
    assert await _document_count(session_factory) == before


@pytest.mark.parametrize("name", ["2021答案.PDF", "２０２１答案.pdf", " 2021答案 .pdf", "2021答案"])
async def test_case_width_spacing_and_extension_do_not_escape_the_check(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, name: str
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    assert (await _register(client, token, name="2021答案.pdf", checksum="a" * 64)).status_code == 200

    response = await _register(client, token, name=name, checksum="c" * 64)

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_document_name"


@pytest.mark.parametrize("name", ["2021答案 (1).pdf", "2021答案-副本.pdf", "2021试卷.pdf"])
async def test_renamed_copies_pass_the_name_check(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, name: str
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    assert (await _register(client, token, name="2021答案.pdf", checksum="a" * 64)).status_code == 200

    response = await _register(client, token, name=name, checksum="d" * 64)

    assert response.status_code == 200, response.text
    assert response.json()["dedup"] is False


async def test_allow_duplicate_name_creates_a_second_same_named_document(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    assert (await _register(client, token, name="2021答案.pdf", checksum="a" * 64)).status_code == 200

    response = await _register(
        client, token, name="2021答案.pdf", checksum="e" * 64, allowDuplicateName=True
    )

    assert response.status_code == 200, response.text
    async with session_factory() as session:
        document = await session.get(Document, UUID(response.json()["documentId"]))
        assert document is not None
        assert document.name_key == "2021答案"
    third = await _register(client, token, name="2021答案.pdf", checksum="f" * 64)
    assert third.status_code == 409
    assert third.json()["extra"]["sameNameCount"] == 2
    assert third.json()["extra"]["existingDocumentId"] == response.json()["documentId"]  # 最近一份


async def test_same_file_is_still_reused_before_the_name_check(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """① 先于 ②：checksum 相同就是同一个文件，照旧复用，不报同名。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    first = await _register(client, token, name="2021答案.pdf", checksum="a" * 64)

    again = await _register(client, token, name="2021答案.pdf", checksum="a" * 64)

    assert again.status_code == 200, again.text
    assert again.json() == {**first.json(), "dedup": True}


async def test_failed_or_foreign_same_named_documents_do_not_block(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async with session_factory() as session:
        session.add_all(
            [
                Document(
                    tenant_id=seeded_teacher.home_tenant.id,
                    name="2022答案.pdf",
                    mime_type="application/pdf",
                    page_count=4,
                    status=DocumentStatus.FAILED,
                ),
                Document(
                    tenant_id=seeded_teacher.other_tenant.id,
                    name="2022答案.pdf",
                    mime_type="application/pdf",
                    page_count=4,
                    status=DocumentStatus.COMPLETE,
                ),
            ]
        )
        await session.commit()
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _register(client, token, name="2022答案.pdf", checksum="9" * 64)

    assert response.status_code == 200, response.text


# ── §三 整卷内容查重 ─────────────────────────────────────────────────────────

_PAGES = [f"第{n}页 下面是这一页的题目文字，用来比较两份文档是不是同一份卷子 {n * 7}" for n in range(1, 5)]


async def _document_with_pages(
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: UUID,
    *,
    name: str,
    texts: list[str | None],
    status: DocumentStatus = DocumentStatus.UPLOADING,
    store_fingerprints: bool = False,
) -> UUID:
    async with session_factory() as session:
        document = Document(
            tenant_id=tenant_id,
            name=name,
            mime_type="application/pdf",
            page_count=len(texts),
            status=status,
            created_by=await seeded_uploader_id(session),  # 终审 C1：内容查重只比调用方自己的文档
        )
        if store_fingerprints:
            document.page_fingerprints = [page_fingerprint(t) if t else None for t in texts]
        session.add(document)
        await session.flush()
        session.add_all(
            [
                Page(
                    tenant_id=tenant_id,
                    document_id=document.id,
                    page_number=n,
                    storage_key=f"t/{tenant_id}/documents/{document.id}/pages/{n}.jpg",
                    width=800,
                    height=1200,
                    text_layer=None if text is None else {"text": text},
                )
                for n, text in enumerate(texts, start=1)
            ]
        )
        await session.commit()
        return document.id


async def _queue(client: AsyncClient, token: str, document_id: UUID, **body: object) -> Any:
    return await client.post(f"/documents/{document_id}/queue", headers=_auth(token), json=body)


async def test_same_content_is_stopped_at_first_queue(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    tenant = seeded_teacher.home_tenant.id
    existing = await _document_with_pages(
        session_factory,
        tenant,
        name="2021答案.pdf",
        texts=list(_PAGES),
        status=DocumentStatus.COMPLETE,
        store_fingerprints=True,
    )
    # 只差空白与标点的副本算同一份（归一化会去掉它们）；改过一页的见下面 ``one_page_changed``。
    copy = await _document_with_pages(
        session_factory,
        tenant,
        name="2021答案-副本.pdf",
        texts=[text.replace("，", ", ") + "  " for text in _PAGES],
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _queue(client, token, copy)

    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "duplicate_document_content"
    assert body["extra"]["existingDocumentId"] == str(existing)
    assert body["extra"]["existingName"] == "2021答案.pdf"
    assert body["extra"]["existingStatus"] == "complete"
    assert (body["extra"]["matchedPages"], body["extra"]["comparedPages"]) == (4, 4)
    async with session_factory() as session:
        assert await session.get(DocumentJob, copy) is None  # 不建任务、不调模型
        document = await session.get(Document, copy)
        assert document is not None
        assert document.status == DocumentStatus.UPLOADING
        assert document.page_fingerprints is None  # 409 整个请求回滚


async def test_allow_duplicate_content_queues_and_stores_fingerprints(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    tenant = seeded_teacher.home_tenant.id
    await _document_with_pages(
        session_factory, tenant, name="a.pdf", texts=list(_PAGES), status=DocumentStatus.REVIEWING,
        store_fingerprints=True,
    )
    copy = await _document_with_pages(session_factory, tenant, name="b.pdf", texts=list(_PAGES))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _queue(client, token, copy, allowDuplicateContent=True)

    assert response.status_code == 202, response.text
    async with session_factory() as session:
        assert await session.get(DocumentJob, copy) is not None
        document = await session.get(Document, copy)
        assert document is not None
        assert document.page_fingerprints == [page_fingerprint(t) for t in _PAGES]


async def test_different_or_uncomparable_documents_are_not_stopped(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    tenant = seeded_teacher.home_tenant.id
    await _document_with_pages(
        session_factory, tenant, name="a.pdf", texts=list(_PAGES), status=DocumentStatus.COMPLETE,
        store_fingerprints=True,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    changed = "第4页 这一页换成了完全不同的内容，比如新加了一道附加题"
    one_page_changed: list[str | None] = [*_PAGES[:3], changed]
    scanned: list[str | None] = [None, None, None, None]  # 没有文字层
    two_text_pages: list[str | None] = [_PAGES[0], _PAGES[1], None, None]  # 可比页不足 3 页
    five_pages: list[str | None] = [*_PAGES, "第5页 多出来的一页答题卡，页数不同就不是同一份"]

    cases: list[list[str | None]] = [one_page_changed, scanned, two_text_pages, five_pages]
    for index, texts in enumerate(cases):
        document_id = await _document_with_pages(session_factory, tenant, name=f"x{index}.pdf", texts=texts)
        response = await _queue(client, token, document_id)
        assert response.status_code == 202, (index, response.text)


async def test_candidates_are_only_queued_documents_of_the_same_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    home = seeded_teacher.home_tenant.id
    for status in (DocumentStatus.UPLOADING, DocumentStatus.FAILED):
        await _document_with_pages(
            session_factory, home, name=f"{status}.pdf", texts=list(_PAGES), status=status,
            store_fingerprints=True,
        )
    await _document_with_pages(
        session_factory, seeded_teacher.other_tenant.id, name="他校.pdf", texts=list(_PAGES),
        status=DocumentStatus.COMPLETE, store_fingerprints=True,
    )
    copy = await _document_with_pages(session_factory, home, name="copy.pdf", texts=list(_PAGES))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _queue(client, token, copy)

    assert response.status_code == 202, response.text


async def test_requeue_after_the_first_queue_is_not_checked(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """重新识别（状态已不是 ``uploading``）不查——它本来就是那份文档自己。"""
    tenant = seeded_teacher.home_tenant.id
    await _document_with_pages(
        session_factory, tenant, name="a.pdf", texts=list(_PAGES), status=DocumentStatus.COMPLETE,
        store_fingerprints=True,
    )
    reviewing = await _document_with_pages(
        session_factory, tenant, name="b.pdf", texts=list(_PAGES), status=DocumentStatus.REVIEWING
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _queue(client, token, reviewing)

    assert response.status_code == 202, response.text
