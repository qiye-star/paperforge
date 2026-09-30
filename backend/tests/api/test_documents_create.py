"""``POST /documents``、``GET /documents``、``POST /documents/{id}/confirm-upload`` ——

阶段 10 上传路径上的三个真实端点（docs/rebuild/10 §1.3，实施计划 §1.2/§1.4）。

覆盖：新建/dedup 二次调用（同 id）/``failed`` 不 dedup/``source_only`` 移除后仍 dedup/
跨租户隔离（列表 + 确认上传一律 404）/confirm-upload 的 key 用途与归属校验、非 PDF 魔数、
对象缺失/列表分页 + 三个筛选 + ``pageSize`` 超限 422。

分页/排序**机制**（信封形状、``sort`` 解析）与 ``GET /questions`` 共用
``tests/api/test_pagination_contract.py`` 已覆盖的部分，这里只测本端点自己的查询语义。
"""

from __future__ import annotations

from typing import Any, NamedTuple, cast
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.time import now
from jianti_domains.storage_keys import Bucket, original_key, page_key
from tests.api.conftest import MintTokenFn, SeededTeacher

#: 只要头 5 字节是 ``%PDF-`` 就通过——服务端刻意不做更深的解析（见 storage_keys.PDF_MAGIC）。
_PDF_BYTES = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"
_NOT_PDF_BYTES = b"<html><body>not a pdf at all</body></html>"


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _create_document(
    client: AsyncClient,
    token: str,
    *,
    name: str | None = None,
    checksum: str = "a" * 64,
    page_count: int = 1,
    **metadata: object,
) -> dict[str, Any]:
    # 10f 起同名会被拦（``duplicate_document_name``）：默认名跟着 checksum 走，不同的文件不同名。
    response = await client.post(
        "/documents",
        headers=_auth_headers(token),
        json={
            "name": name or f"示例试卷-{checksum[:8]}",
            "pageCount": page_count,
            "checksum": checksum,
            **metadata,
        },
    )
    assert response.status_code == 200, response.text
    return cast("dict[str, Any]", response.json())


# ── POST /documents ──────────────────────────────────────────


async def test_create_document_inserts_row_and_returns_no_dedup(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _create_document(
        client,
        token,
        name="2020 年数学卷",
        checksum="b" * 64,
        page_count=12,
        subject="数学",
        grade="高一",
        sourceYear=2020,
        sourceExamType="期末",
        sourceRegion="海淀",
        sourceTextbook="人教A版",
        sourceSchool="示例一中",
    )

    assert body["dedup"] is False
    assert body["status"] == "uploading"
    document_id = body["documentId"]

    async with session_factory() as session:
        document = (
            await session.execute(select(Document).where(Document.id == UUID(str(document_id))))
        ).scalar_one()
    assert document.tenant_id == seeded_teacher.home_tenant.id
    assert document.name == "2020 年数学卷"
    assert document.mime_type == "application/pdf"
    assert document.page_count == 12
    assert document.checksum == "b" * 64
    assert document.status is DocumentStatus.UPLOADING
    assert document.original_key is None
    # 元数据逐字段落库（camelCase 线上名 → snake_case 列名由 CamelModel 负责转换）。
    assert document.subject == "数学"
    assert document.grade == "高一"
    assert document.source_year == 2020
    assert document.source_exam_type == "期末"
    assert document.source_region == "海淀"
    assert document.source_textbook == "人教A版"
    assert document.source_school == "示例一中"


async def test_create_document_same_checksum_dedups_to_same_id(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """docs/rebuild/10 §1.3 第 2 步：命中已完成的直接短路，不重复上传、不新建行。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    first = await _create_document(client, token, checksum="c" * 64, page_count=3)
    second = await _create_document(client, token, checksum="c" * 64, page_count=3, name="改名重传")

    assert second["dedup"] is True
    assert second["documentId"] == first["documentId"]
    assert second["status"] == "uploading"

    async with session_factory() as session:
        rows = (
            await session.execute(
                select(Document).where(
                    Document.tenant_id == seeded_teacher.home_tenant.id,
                    Document.checksum == "c" * 64,
                )
            )
        ).scalars().all()
    assert len(rows) == 1, "dedup 命中时绝不能插入第二行"


async def test_create_document_failed_does_not_dedup(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``failed`` 是一次坏掉的尝试，不该让同一份 PDF 永远传不进来——重传建新行。"""
    async with session_factory() as session:
        failed = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="坏掉的卷子",
            mime_type="application/pdf",
            page_count=1,
            checksum="d" * 64,
            status=DocumentStatus.FAILED,
        )
        session.add(failed)
        await session.commit()
        failed_id = failed.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _create_document(client, token, checksum="d" * 64)

    assert body["dedup"] is False
    assert UUID(str(body["documentId"])) != failed_id

    async with session_factory() as session:
        rows = (
            await session.execute(
                select(Document).where(
                    Document.tenant_id == seeded_teacher.home_tenant.id,
                    Document.checksum == "d" * 64,
                )
            )
        ).scalars().all()
    assert {row.status for row in rows} == {DocumentStatus.FAILED, DocumentStatus.UPLOADING}


async def test_create_document_source_only_removed_still_dedups(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``source_only`` 删除只清 ``original_key`` 并写 ``source_removed_at``，行还在——

    去重谓词是 ``tenant_id + checksum + status != 'failed'``，被移除过来源的文档仍然命中
    （brief 明确裁定的简化，见 ``jianti_domains.ingestion.document_dedup``）。
    """
    async with session_factory() as session:
        removed = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="来源已移除的卷子",
            mime_type="application/pdf",
            page_count=1,
            checksum="e" * 64,
            status=DocumentStatus.REVIEWING,
            original_key=None,
            source_removed_at=now(),
            created_by=seeded_teacher.user.id,  # 终审 C1：去重按上传者
        )
        session.add(removed)
        await session.commit()
        removed_id = removed.id

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _create_document(client, token, checksum="e" * 64)

    assert body["dedup"] is True
    assert body["documentId"] == str(removed_id)
    assert body["status"] == "reviewing"


async def test_create_document_dedup_is_scoped_to_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """他校已有同 checksum 的文档不影响本校——去重谓词的第一项就是 ``tenant_id``。"""
    async with session_factory() as session:
        session.add(
            Document(
                tenant_id=seeded_teacher.other_tenant.id,
                name="他校同内容试卷",
                mime_type="application/pdf",
                page_count=1,
                checksum="f" * 64,
                status=DocumentStatus.COMPLETE,
            )
        )
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    body = await _create_document(client, token, checksum="f" * 64)

    assert body["dedup"] is False


async def test_create_document_rejects_server_side_fields(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """``extra="forbid"``：客户端不能塞 ``status``/``originalKey`` 这类服务端字段。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/documents",
        headers=_auth_headers(token),
        json={"name": "x", "pageCount": 1, "checksum": "a" * 64, "status": "complete"},
    )
    assert response.status_code == 422


async def test_create_document_rejects_zero_page_count(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/documents",
        headers=_auth_headers(token),
        json={"name": "x", "pageCount": 0, "checksum": "a" * 64},
    )
    assert response.status_code == 422


async def test_create_document_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.post(
        "/documents", json={"name": "x", "pageCount": 1, "checksum": "a" * 64}
    )
    assert response.status_code == 401


# ── GET /documents ───────────────────────────────────────────


class SeededOtherTenantDocument(NamedTuple):
    document: Document


@pytest_asyncio.fixture(loop_scope="session")
async def other_tenant_document(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> SeededOtherTenantDocument:
    """``seeded_teacher.other_tenant`` 里的一份文档——列表端点的跨租户隔离断言需要它。"""
    async with session_factory() as session:
        document = Document(
            tenant_id=seeded_teacher.other_tenant.id,
            name="他校试卷",
            mime_type="application/pdf",
            page_count=1,
            checksum="9" * 64,
        )
        session.add(document)
        await session.commit()
        return SeededOtherTenantDocument(document=document)


async def test_list_documents_returns_own_tenant_rows_paginated(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    other_tenant_document: SeededOtherTenantDocument,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = [
        await _create_document(client, token, checksum=str(index) * 64, name=f"卷 {index}")
        for index in range(1, 4)
    ]
    expected_ids = {str(item["documentId"]) for item in created}

    first_page = await client.get("/documents", headers=_auth_headers(token), params={"pageSize": 2})
    assert first_page.status_code == 200
    body = first_page.json()
    assert body["pagination"] == {"page": 1, "pageSize": 2, "total": 3, "pageCount": 2}
    assert len(body["items"]) == 2
    assert set(body["items"][0]) == {"id", "name", "status", "pageCount", "createdAt", "contentKind"}

    second_page = await client.get(
        "/documents", headers=_auth_headers(token), params={"page": 2, "pageSize": 2}
    )
    assert second_page.status_code == 200
    second_body = second_page.json()
    assert second_body["pagination"]["page"] == 2
    assert len(second_body["items"]) == 1

    returned_ids = {item["id"] for item in body["items"]} | {
        item["id"] for item in second_body["items"]
    }
    assert returned_ids == expected_ids
    assert str(other_tenant_document.document.id) not in returned_ids


async def test_list_documents_filters_by_subject_grade_and_status(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    math_senior_one = await _create_document(
        client, token, checksum="1" * 64, subject="数学", grade="高一"
    )
    await _create_document(client, token, checksum="2" * 64, subject="数学", grade="高二")
    await _create_document(client, token, checksum="3" * 64, subject="物理", grade="高一")

    async with session_factory() as session:
        document = (
            await session.execute(
                select(Document).where(Document.id == UUID(str(math_senior_one["documentId"])))
            )
        ).scalar_one()
        document.status = DocumentStatus.REVIEWING
        await session.commit()

    async def _total(**params: str) -> int:
        response = await client.get("/documents", headers=_auth_headers(token), params=params)
        assert response.status_code == 200, response.text
        return int(response.json()["pagination"]["total"])

    assert await _total() == 3
    assert await _total(subject="数学") == 2
    assert await _total(grade="高一") == 2
    assert await _total(subject="数学", grade="高一") == 1
    assert await _total(status="uploading") == 2
    assert await _total(status="reviewing") == 1
    assert await _total(subject="数学", status="reviewing") == 1
    assert await _total(subject="英语") == 0


async def test_list_documents_page_size_over_limit_is_422_not_clamped(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """与旧系统 ``Math.min(100, ...)`` 静默截断是故意的破坏性变更（docs/rebuild/06 §二）。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/documents", headers=_auth_headers(token), params={"pageSize": 101})
    assert response.status_code == 422


async def test_list_documents_rejects_unknown_status_filter(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        "/documents", headers=_auth_headers(token), params={"status": "not-a-status"}
    )
    assert response.status_code == 422


async def test_list_documents_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/documents")
    assert response.status_code == 401


# ── POST /documents/{id}/confirm-upload ──────────────────────


async def test_confirm_upload_writes_original_key(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _create_document(client, token, checksum="a" * 64)
    document_id = UUID(str(created["documentId"]))
    key = original_key(document_id)
    await memory_storage.put_bytes(
        key, _PDF_BYTES, bucket=Bucket.DOCUMENTS, content_type="application/pdf"
    )

    response = await client.post(
        f"/documents/{document_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": key},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["documentId"] == str(document_id)
    assert body["status"] == "uploading"  # 状态不上移——归队列/入库流程

    async with session_factory() as session:
        document = (
            await session.execute(select(Document).where(Document.id == document_id))
        ).scalar_one()
    assert document.original_key == key


async def test_confirm_upload_non_pdf_is_rejected_and_object_removed(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _create_document(client, token, checksum="a" * 64)
    document_id = UUID(str(created["documentId"]))
    key = original_key(document_id)
    await memory_storage.put_bytes(
        key, _NOT_PDF_BYTES, bucket=Bucket.DOCUMENTS, content_type="application/pdf"
    )

    response = await client.post(
        f"/documents/{document_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": key},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "not_a_pdf"
    # 拒绝的上传先尽力删除对象，不留孤儿（与页面确认同一约定）。
    assert await memory_storage.stat(key, bucket=Bucket.DOCUMENTS) is None

    async with session_factory() as session:
        document = (
            await session.execute(select(Document).where(Document.id == document_id))
        ).scalar_one()
    assert document.original_key is None


async def test_confirm_upload_missing_object_is_upload_not_completed(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _create_document(client, token, checksum="a" * 64)
    document_id = UUID(str(created["documentId"]))

    response = await client.post(
        f"/documents/{document_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": original_key(document_id)},
    )
    assert response.status_code == 409
    assert response.json()["code"] == "upload_not_completed"


async def test_confirm_upload_wrong_purpose_key_is_rejected(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """页图 key（``purpose=page``）不能拿来确认原卷。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _create_document(client, token, checksum="a" * 64)
    document_id = UUID(str(created["documentId"]))

    response = await client.post(
        f"/documents/{document_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": page_key(document_id, 1, "b" * 64, "png")},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "invalid_storage_key"


async def test_confirm_upload_key_for_other_document_is_rejected(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """不能拿另一份文档的 original key 蹭权限。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _create_document(client, token, checksum="a" * 64)
    document_id = UUID(str(created["documentId"]))

    response = await client.post(
        f"/documents/{document_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": original_key(uuid4())},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "invalid_storage_key"


async def test_confirm_upload_cross_tenant_document_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    other_tenant_document: SeededOtherTenantDocument,
) -> None:
    """跨租户确认上传一律 404，不是 403——全系统规则。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    foreign_id = other_tenant_document.document.id

    response = await client.post(
        f"/documents/{foreign_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": original_key(foreign_id)},
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_confirm_upload_for_missing_document_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    unknown_id = uuid4()
    response = await client.post(
        f"/documents/{unknown_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": original_key(unknown_id)},
    )
    assert response.status_code == 404


async def test_confirm_upload_rejects_extra_request_fields(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _create_document(client, token, checksum="a" * 64)
    document_id = UUID(str(created["documentId"]))

    response = await client.post(
        f"/documents/{document_id}/confirm-upload",
        headers=_auth_headers(token),
        json={"key": original_key(document_id), "status": "complete"},
    )
    assert response.status_code == 422


async def test_confirm_upload_without_token_is_unauthenticated(client: AsyncClient) -> None:
    unknown_id = uuid4()
    response = await client.post(
        f"/documents/{unknown_id}/confirm-upload", json={"key": original_key(unknown_id)}
    )
    assert response.status_code == 401
