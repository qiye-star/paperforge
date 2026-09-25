"""``POST /files/upload-url``、``GET /files/url``、``POST /documents/{id}/pages`` —— 存储层

的三个真实端点。验收清单要点逐条覆盖：跨租户 key 签发 404（#验收清单最后一条）、路径穿越
422（验收 #7，绝不能是 200）、声明尺寸与实际不符 422 且对象已从 store 消失。
"""

from __future__ import annotations

from typing import NamedTuple
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    SubmissionStatus,
    TenantKind,
    TenantStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_adapters.db.models.ingestion import Page
from jianti_adapters.db.models.teaching import Student, Submission
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_domains.storage_keys import Bucket, page_key, submission_image_key
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# ── POST /files/upload-url ───────────────────────────────────


async def test_upload_url_for_own_document_succeeds(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "page",
            "contentType": "image/jpeg",
            "size": 12345,
            "documentId": str(seeded_questions.document.id),
            "pageNumber": 1,
            "sha256": "a" * 64,
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["key"].startswith(f"documents/{seeded_questions.document.id}/pages/")
    assert body["method"] == "POST"
    assert body["maxBytes"] > 0


async def test_upload_url_for_cross_tenant_document_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """验收清单：跨租户 key 签发返回 404。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "page",
            "contentType": "image/jpeg",
            "size": 12345,
            "documentId": str(seeded_questions.other_document.id),
            "pageNumber": 1,
            "sha256": "a" * 64,
        },
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_upload_url_for_unknown_document_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "original",
            "contentType": "application/pdf",
            "size": 1000,
            "documentId": str(uuid4()),
        },
    )
    assert response.status_code == 404


async def test_upload_url_rejects_client_supplied_key_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """客户端永远不提供 key——``extra="forbid"`` 让上传路径完全没有穿越面。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "original",
            "contentType": "application/pdf",
            "size": 1000,
            "documentId": str(seeded_questions.document.id),
            "key": "documents/../../etc/passwd",
        },
    )
    assert response.status_code == 422


async def test_upload_url_rejects_content_type_not_matching_purpose(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "original",
            "contentType": "image/jpeg",  # original 只接受 application/pdf
            "size": 1000,
            "documentId": str(seeded_questions.document.id),
        },
    )
    assert response.status_code == 422


async def test_upload_url_rejects_size_over_limit(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "original",
            "contentType": "application/pdf",
            "size": 200 * 1024 * 1024,  # 上限 100MB
            "documentId": str(seeded_questions.document.id),
        },
    )
    assert response.status_code == 413


async def test_upload_url_missing_required_field_for_purpose_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        "/files/upload-url",
        headers=_auth_headers(token),
        json={
            "purpose": "page",
            "contentType": "image/jpeg",
            "size": 1000,
            "documentId": str(seeded_questions.document.id),
            # 漏了 pageNumber/sha256
        },
    )
    assert response.status_code == 422


# ── GET /files/url ────────────────────────────────────────────


async def test_download_url_for_owned_document_succeeds(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    key = f"documents/{seeded_questions.document.id}/original/source.pdf"
    response = await client.get("/files/url", params={"key": key}, headers=_auth_headers(token))
    assert response.status_code == 200
    assert "url" in response.json()


async def test_download_url_path_traversal_is_422_never_200(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    """验收 #7：绝不能是 200。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        "/files/url", params={"key": "documents/../../etc/passwd"}, headers=_auth_headers(token)
    )
    assert response.status_code == 422
    assert response.status_code != 200


async def test_download_url_cross_tenant_document_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    key = f"documents/{seeded_questions.other_document.id}/original/source.pdf"
    response = await client.get("/files/url", params={"key": key}, headers=_auth_headers(token))
    assert response.status_code == 404


async def test_download_url_without_token_is_unauthenticated(client: AsyncClient) -> None:
    response = await client.get("/files/url", params={"key": "documents/x/original/source.pdf"})
    assert response.status_code == 401


# ── POST /documents/{id}/pages（confirmPageUpload）─────────────


async def test_confirm_page_upload_happy_path(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
) -> None:
    from io import BytesIO

    from PIL import Image

    document_id = seeded_questions.document.id
    key = page_key(document_id, 1, "b" * 64, "png")
    image = Image.new("RGB", (800, 600), (255, 0, 0))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    await memory_storage.put_bytes(key, buffer.getvalue(), bucket=Bucket.DOCUMENTS, content_type="image/png")

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{document_id}/pages",
        headers=_auth_headers(token),
        json={"key": key, "pageNumber": 1, "contentType": "image/png", "width": 800, "height": 600},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["width"] == 800
    assert body["height"] == 600
    assert body["pageNumber"] == 1


async def test_confirm_page_upload_persists_text_layer_and_image_hypotheses(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """08b：路径 A 的文字层/图片候选随确认上传一起写入 pages 表——教师端未来的上传流程
    唯一的写入口。
    """
    from io import BytesIO

    from PIL import Image

    document_id = seeded_questions.document.id
    key = page_key(document_id, 3, "d" * 64, "png")
    image = Image.new("RGB", (800, 600), (0, 0, 255))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    await memory_storage.put_bytes(key, buffer.getvalue(), bucket=Bucket.DOCUMENTS, content_type="image/png")

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{document_id}/pages",
        headers=_auth_headers(token),
        json={
            "key": key,
            "pageNumber": 3,
            "contentType": "image/png",
            "width": 800,
            "height": 600,
            "textLayer": {"text": "第一题 已知函数……"},
            "imageHypotheses": {"hints": ["后 4 张图可能是同一组选项 A-D"]},
        },
    )
    assert response.status_code == 200

    async with session_factory() as session:
        page = (
            await session.execute(
                select(Page).where(Page.document_id == document_id, Page.page_number == 3)
            )
        ).scalar_one()
    assert page.text_layer == {"text": "第一题 已知函数……"}
    assert page.image_hypotheses == {"hints": ["后 4 张图可能是同一组选项 A-D"]}


async def test_confirm_page_upload_declared_800x600_actual_400x300_is_rejected(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
) -> None:
    """验收清单原句，走完整 HTTP 路径：声明为 800x600 实际 400x300 的图被拒，

    且上传的对象已经从 store 里消失。
    """
    from io import BytesIO

    from PIL import Image

    document_id = seeded_questions.document.id
    key = page_key(document_id, 2, "c" * 64, "png")
    image = Image.new("RGB", (400, 300), (0, 255, 0))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    await memory_storage.put_bytes(key, buffer.getvalue(), bucket=Bucket.DOCUMENTS, content_type="image/png")

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{document_id}/pages",
        headers=_auth_headers(token),
        json={"key": key, "pageNumber": 2, "contentType": "image/png", "width": 800, "height": 600},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "image_dimension_mismatch"
    assert await memory_storage.stat(key, bucket=Bucket.DOCUMENTS) is None


async def test_confirm_page_upload_key_for_different_document_is_rejected(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """key 与 URL 里的 document_id 对不上——不能通过声明另一份文档的 key 蹭权限。"""
    other_key = page_key(seeded_questions.other_document.id, 1, "d" * 64, "png")
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/documents/{seeded_questions.document.id}/pages",
        headers=_auth_headers(token),
        json={"key": other_key, "pageNumber": 1, "contentType": "image/png", "width": 10, "height": 10},
    )
    assert response.status_code == 422


# ── SubmissionKey ACL：学生只能读自己的提交 ─────────────────────


class SeededSubmission(NamedTuple):
    submission_id: UUID
    owner_casdoor_id: str
    other_casdoor_id: str


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_submission(session_factory: async_sessionmaker[AsyncSession]) -> SeededSubmission:
    """一个学校租户、两个学生账号，提交属于学生 A——验收"学生 token + 另一学生的提交 key

    → 404"要的正是这份数据形状。
    """
    async with session_factory() as session:
        tenant = Tenant(name="示例三中", kind=TenantKind.SCHOOL, status=TenantStatus.ACTIVE)
        session.add(tenant)
        await session.flush()

        owner_user = User(
            casdoor_id="u-student-owner",
            email="owner@example.com",
            display_name="学生甲",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        other_user = User(
            casdoor_id="u-student-other",
            email="other@example.com",
            display_name="学生乙",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add_all([owner_user, other_user])
        await session.flush()

        for user in (owner_user, other_user):
            session.add(
                TenantMember(
                    tenant_id=tenant.id,
                    user_id=user.id,
                    role=MembershipRole.STUDENT,
                    status=MembershipStatus.ACTIVE,
                )
            )

        owner_student = Student(tenant_id=tenant.id, student_no="S001", name="学生甲", user_id=owner_user.id)
        session.add(owner_student)
        await session.flush()

        submission = Submission(
            tenant_id=tenant.id,
            assignment_id=uuid4(),
            class_id=uuid4(),
            student_id=owner_student.id,
            status=SubmissionStatus.ASSIGNED,
        )
        session.add(submission)
        await session.commit()

        return SeededSubmission(
            submission_id=submission.id,
            owner_casdoor_id=owner_user.casdoor_id,
            other_casdoor_id=other_user.casdoor_id,
        )


async def test_download_url_for_own_submission_succeeds(
    client: AsyncClient, mint_token: MintTokenFn, seeded_submission: SeededSubmission
) -> None:
    key = submission_image_key(seeded_submission.submission_id, uuid4(), 0, "jpg")
    token = mint_token(sub=seeded_submission.owner_casdoor_id)
    response = await client.get("/files/url", params={"key": key}, headers=_auth_headers(token))
    assert response.status_code == 200


async def test_download_url_for_other_students_submission_is_not_found(
    client: AsyncClient, mint_token: MintTokenFn, seeded_submission: SeededSubmission
) -> None:
    """验收清单：学生 token + 另一学生的提交 key → 404。"""
    key = submission_image_key(seeded_submission.submission_id, uuid4(), 0, "jpg")
    token = mint_token(sub=seeded_submission.other_casdoor_id)
    response = await client.get("/files/url", params={"key": key}, headers=_auth_headers(token))
    assert response.status_code == 404
