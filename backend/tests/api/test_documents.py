"""``GET /documents/{id}`` —— 06 唯一一个带真实查询的原卷端点，外加两个契约占位。

验收 #3（``docs/rebuild/06``）的核心断言在这里之外——无路由 404 在 ``test_errors.py`` 已经
覆盖；这里测的是有路由、有真实处理器时的 404（不存在的 id / 跨租户 id）与 200 两条路径。

10 阶段 Task 2 在此追加 ``confirmPageUpload`` 的覆盖落点/三分支决策 + ``GET /tenant/settings``
的读路径（brief 指定扩这个文件，不另建并行文件）。
"""

from __future__ import annotations

from io import BytesIO
from typing import Any
from uuid import UUID, uuid4

from httpx import AsyncClient
from PIL import Image
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    ExtractionRunStatus,
    MembershipRole,
    MembershipStatus,
    TeacherMode,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import QuestionRegion
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.ingestion import ExtractionRun, Page
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.storage_keys import Bucket, page_key
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _put_page_image(
    store: InMemoryStorage,
    *,
    document_id: UUID,
    page_number: int,
    checksum: str,
    size: tuple[int, int] = (800, 600),
    color: tuple[int, int, int] = (255, 0, 0),
) -> str:
    """把一张真 PNG 放进内存存储，返回它对应的页面 key（``page_key`` 与真实上传路径一致）。"""
    key = page_key(document_id, page_number, checksum, "png")
    buffer = BytesIO()
    Image.new("RGB", size, color).save(buffer, format="PNG")
    await store.put_bytes(key, buffer.getvalue(), bucket=Bucket.DOCUMENTS, content_type="image/png")
    return key


async def _confirm_page(
    client: AsyncClient,
    token: str,
    *,
    document_id: UUID,
    key: str,
    page_number: int,
    checksum: str | None = None,
    width: int = 800,
    height: int = 600,
) -> Any:
    body: dict[str, object] = {
        "key": key,
        "pageNumber": page_number,
        "contentType": "image/png",
        "width": width,
        "height": height,
    }
    if checksum is not None:
        body["checksum"] = checksum
    return await client.post(
        f"/documents/{document_id}/pages", headers=_auth_headers(token), json=body
    )


async def _page_rows(
    session_factory: async_sessionmaker[AsyncSession], *, document_id: UUID
) -> list[Page]:
    async with session_factory() as session:
        statement = select(Page).where(Page.document_id == document_id).order_by(Page.page_number)
        rows = (await session.execute(statement)).scalars()
        return list(rows)



async def test_get_document_returns_own_document(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/documents/{seeded_questions.document.id}", headers=_auth_headers(token))
    assert response.status_code == 200
    body = response.json()
    assert body["id"] == str(seeded_questions.document.id)
    assert body["name"] == "示例试卷"
    assert body["pageCount"] == 1


async def test_get_document_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.other_document.id}", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_get_document_missing_id_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/documents/{uuid4()}", headers=_auth_headers(token))
    assert response.status_code == 404


async def test_get_document_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get(f"/documents/{uuid4()}")
    assert response.status_code == 401


async def test_document_review_stub_returns_not_implemented(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/documents/{seeded_questions.document.id}/review", headers=_auth_headers(token)
    )
    assert response.status_code == 501
    assert response.json()["extra"]["stage"] == "10"


async def test_delete_document_stub_returns_not_implemented(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """取代旧系统 DELETE /api/documents/{id} 携带 JSON body 的两处之一——POST + body。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/delete",
        headers=_auth_headers(token),
        json={"mode": "source_only"},
    )
    assert response.status_code == 501
    assert response.json()["code"] == "not_implemented"


async def test_delete_document_rejects_invalid_mode(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/delete",
        headers=_auth_headers(token),
        json={"mode": "bogus"},
    )
    assert response.status_code == 422


# ── POST /documents/{id}/pages（confirmPageUpload 的落点/三分支决策）──────────


async def test_confirm_page_upload_same_checksum_is_idempotent_noop(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """同 checksum 二次确认 → 200 且**同一行 id**（NOOP 分支的落点证明）。

    断网重试场景的字面复现：同一页、同一内容再确认一次，得到同一行而不是撞唯一约束或
    重建一行。断言行 id 而不是只断言状态码——这正是"没有写入"的证据。
    """
    document_id = seeded_questions.document.id
    checksum = "a" * 64
    key = await _put_page_image(
        memory_storage, document_id=document_id, page_number=1, checksum=checksum
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    first = await _confirm_page(
        client, token, document_id=document_id, key=key, page_number=1, checksum=checksum
    )
    assert first.status_code == 200, first.text
    first_id = first.json()["id"]

    second = await _confirm_page(
        client, token, document_id=document_id, key=key, page_number=1, checksum=checksum
    )
    assert second.status_code == 200, second.text
    assert second.json()["id"] == first_id

    rows = await _page_rows(session_factory, document_id=document_id)
    assert len(rows) == 1
    assert str(rows[0].id) == first_id


async def test_confirm_page_upload_different_checksum_no_downstream_replaces_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """不同 checksum + 无下游数据 → OVERWRITE：旧行被替换（新 id），响应反映新尺寸。"""
    document_id = seeded_questions.document.id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    key_a = await _put_page_image(
        memory_storage, document_id=document_id, page_number=1, checksum="a" * 64, size=(800, 600)
    )
    first = await _confirm_page(
        client, token, document_id=document_id, key=key_a, page_number=1, checksum="a" * 64
    )
    assert first.status_code == 200, first.text
    old_id = first.json()["id"]

    key_b = await _put_page_image(
        memory_storage,
        document_id=document_id,
        page_number=1,
        checksum="b" * 64,
        size=(640, 480),
        color=(0, 0, 255),
    )
    second = await _confirm_page(
        client,
        token,
        document_id=document_id,
        key=key_b,
        page_number=1,
        checksum="b" * 64,
        width=640,
        height=480,
    )
    assert second.status_code == 200, second.text
    body = second.json()
    assert body["id"] != old_id
    assert body["width"] == 640
    assert body["height"] == 480
    assert body["storageKey"] == key_b

    rows = await _page_rows(session_factory, document_id=document_id)
    assert len(rows) == 1
    assert str(rows[0].id) == body["id"]
    assert rows[0].checksum == "b" * 64


async def test_confirm_page_upload_question_region_locks_page(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """有 ``question_regions`` 指向该页 + 不同 checksum → 409 ``page_content_locked``。

    断言错误码、文案含页码（规格 §三），以及**既有页面行没被动过**（id/checksum 不变、
    没有多出一行）。
    """
    document_id = seeded_questions.document.id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    key_a = await _put_page_image(
        memory_storage, document_id=document_id, page_number=1, checksum="a" * 64
    )
    first = await _confirm_page(
        client, token, document_id=document_id, key=key_a, page_number=1, checksum="a" * 64
    )
    assert first.status_code == 200, first.text
    page_id = UUID(first.json()["id"])

    async with session_factory() as session:
        page = await session.get(Page, page_id)
        assert page is not None
        session.add(
            QuestionRegion(
                tenant_id=seeded_teacher.home_tenant.id,
                question_id=seeded_questions.questions[0].id,
                page_id=page.id,
                page_number=1,
                bbox={"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
            )
        )
        await session.commit()

    key_b = await _put_page_image(
        memory_storage,
        document_id=document_id,
        page_number=1,
        checksum="b" * 64,
        color=(0, 0, 255),
    )
    locked = await _confirm_page(
        client, token, document_id=document_id, key=key_b, page_number=1, checksum="b" * 64
    )
    assert locked.status_code == 409, locked.text
    body = locked.json()
    assert body["code"] == "page_content_locked"
    assert "第 1 页" in body["detail"]

    rows = await _page_rows(session_factory, document_id=document_id)
    assert len(rows) == 1
    assert str(rows[0].id) == str(page_id)
    assert rows[0].checksum == "a" * 64


async def test_confirm_page_upload_complete_extraction_run_locks_page(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """存在 ``complete`` 的 extraction_run（按 ``document_id + page_number`` 判定）也锁页。"""
    document_id = seeded_questions.document.id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    key_a = await _put_page_image(
        memory_storage, document_id=document_id, page_number=1, checksum="a" * 64
    )
    first = await _confirm_page(
        client, token, document_id=document_id, key=key_a, page_number=1, checksum="a" * 64
    )
    assert first.status_code == 200, first.text

    async with session_factory() as session:
        session.add(
            ExtractionRun(
                tenant_id=seeded_teacher.home_tenant.id,
                document_id=document_id,
                page_number=1,
                provider="openai",
                model="gpt-vision-test",
                status=ExtractionRunStatus.COMPLETE,
            )
        )
        await session.commit()

    key_b = await _put_page_image(
        memory_storage,
        document_id=document_id,
        page_number=1,
        checksum="b" * 64,
        color=(0, 0, 255),
    )
    locked = await _confirm_page(
        client, token, document_id=document_id, key=key_b, page_number=1, checksum="b" * 64
    )
    assert locked.status_code == 409, locked.text
    assert locked.json()["code"] == "page_content_locked"
    assert "第 1 页" in locked.json()["detail"]


async def test_confirm_page_upload_locked_fails_before_object_validation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """锁页判定发生在昂贵的对象校验**之前**：对象根本不在存储里、且声明尺寸与实际不符，

    仍应是 409（锁）而不是 404（对象缺失）/422（尺寸不符）——这就是"尽早失败"。
    """
    document_id = seeded_questions.document.id
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    async with session_factory() as session:
        page = Page(
            tenant_id=seeded_teacher.home_tenant.id,
            document_id=document_id,
            page_number=1,
            storage_key=page_key(document_id, 1, "a" * 64, "png"),
            width=800,
            height=600,
            checksum="a" * 64,
        )
        session.add(page)
        await session.flush()
        session.add(
            QuestionRegion(
                tenant_id=seeded_teacher.home_tenant.id,
                question_id=seeded_questions.questions[0].id,
                page_id=page.id,
                page_number=1,
                bbox={"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
            )
        )
        await session.commit()

    # 没有任何对象落进 memory_storage，且声明尺寸是故意错的（10x10）。
    missing_key = page_key(document_id, 1, "b" * 64, "png")
    response = await _confirm_page(
        client,
        token,
        document_id=document_id,
        key=missing_key,
        page_number=1,
        checksum="b" * 64,
        width=10,
        height=10,
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "page_content_locked"


async def test_confirm_page_upload_cross_tenant_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """另一个租户的教师拿到租户 A 的文档 id → 404（不是 403，不泄露资源是否存在）。"""
    async with session_factory() as session:
        outsider = User(
            casdoor_id="u-teacher-outsider",
            email="outsider@example.com",
            display_name="他校教师",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(outsider)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.other_tenant.id,
                user_id=outsider.id,
                role=MembershipRole.TEACHER,
                status=MembershipStatus.ACTIVE,
            )
        )
        await session.commit()

    token = mint_token(sub="u-teacher-outsider")
    key = page_key(seeded_questions.document.id, 1, "a" * 64, "png")
    response = await _confirm_page(
        client, token, document_id=seeded_questions.document.id, key=key, page_number=1, checksum="a" * 64
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


# ── GET /tenant/settings ─────────────────────────────────────────────


async def test_get_tenant_settings_returns_default_when_no_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """租户没有 ``tenant_settings`` 行时返回列默认值 ``personal``，且**不落库**。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/tenant/settings", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    assert response.json() == {"teacherMode": "personal"}

    async with session_factory() as session:
        count = (
            await session.execute(
                select(func.count())
                .select_from(TenantSettings)
                .where(TenantSettings.tenant_id == seeded_teacher.home_tenant.id)
            )
        ).scalar_one()
    assert count == 0


async def test_get_tenant_settings_reads_existing_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """有行时返回行里的值——这里种 ``school``，验证不是恒返回默认值。"""
    async with session_factory() as session:
        session.add(
            TenantSettings(
                tenant_id=seeded_teacher.home_tenant.id, teacher_mode=TeacherMode.SCHOOL
            )
        )
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get("/tenant/settings", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    assert response.json() == {"teacherMode": "school"}


async def test_get_tenant_settings_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/tenant/settings")
    assert response.status_code == 401

