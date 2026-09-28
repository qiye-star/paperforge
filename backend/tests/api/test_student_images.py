"""按题拍照（docs/plan/13 Task 5，D6/R13/R22）：上传票据的角色门 → 预签名直传（``InMemoryStorage``）→
确认 / 删除，外加教师读学生照片的任教班级限制（``files_acl``）。

浏览器直传在测试里就是 ``memory_storage.put_bytes``——票据本身不需要真的能被 POST 到任何地方
（见 ``InMemoryStorage``）。
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

from httpx import AsyncClient, Response
from sqlalchemy import select, update

from jianti_adapters.db.enums import AnswerMode, AssignmentStatus
from jianti_adapters.db.models.teaching import Assignment, SubmissionAnswer, TeachingClass
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_core.time import now
from jianti_domains.storage_keys import Bucket, page_key
from tests.api._student_env import (
    SINGLE,
    SOLVE,
    Homework,
    SessionFactory,
    auth,
    jpeg,
    make_homework,
)
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededStudent, SeededTeacher


def _ticket_body(submission_id: UUID, question_id: UUID, index: int, *, size: int = 1000) -> dict[str, Any]:
    return {
        "purpose": "submission",
        "contentType": "image/jpeg",
        "size": size,
        "submissionId": str(submission_id),
        "questionId": str(question_id),
        "index": index,
    }


async def _ticket(
    client: AsyncClient, token: str, submission_id: UUID, question_id: UUID, index: int
) -> Response:
    return await client.post(
        "/files/upload-url", json=_ticket_body(submission_id, question_id, index), headers=auth(token)
    )


async def _confirm(
    client: AsyncClient,
    token: str,
    hw: Homework,
    question_id: UUID,
    key: str,
    *,
    width: int = 40,
    height: int = 30,
) -> Response:
    return await client.post(
        f"/student/submissions/{hw.submission_id}/answers/{question_id}/images",
        json={"key": key, "contentType": "image/jpeg", "width": width, "height": height},
        headers=auth(token),
    )


async def _upload(
    client: AsyncClient,
    storage: InMemoryStorage,
    token: str,
    hw: Homework,
    question_id: UUID,
    index: int,
    data: bytes | None = None,
) -> str:
    ticket = await _ticket(client, token, hw.submission_id, question_id, index)
    assert ticket.status_code == 200, ticket.text
    key = str(ticket.json()["key"])
    await storage.put_bytes(
        key, data if data is not None else jpeg(), bucket=Bucket.UPLOADS, content_type="image/jpeg"
    )
    return key


async def _image_keys(session_factory: SessionFactory, hw: Homework, question_id: UUID) -> list[str] | None:
    async with session_factory() as session:
        return (
            await session.execute(
                select(SubmissionAnswer.image_keys).where(
                    SubmissionAnswer.submission_id == hw.submission_id,
                    SubmissionAnswer.question_id == question_id,
                )
            )
        ).scalar_one_or_none()


async def test_upload_confirm_appends_and_limits_to_three(
    client: AsyncClient,
    memory_storage: InMemoryStorage,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_student.token
    keys = []
    for index in range(3):
        key = await _upload(client, memory_storage, token, hw, SOLVE.id, index)
        assert key == f"submissions/{hw.submission_id}/{SOLVE.id}/{index}.jpg"
        response = await _confirm(client, token, hw, SOLVE.id, key)
        assert response.status_code == 200, response.text
        keys.append(key)
    body = response.json()
    assert [image["key"] for image in body["images"]] == keys
    assert all("expires=300" in image["url"] for image in body["images"])
    assert body["answeredAt"] is not None
    assert await _image_keys(session_factory, hw, SOLVE.id) == keys

    # 重复确认同一个 key 幂等。
    again = await _confirm(client, token, hw, SOLVE.id, keys[0])
    assert again.status_code == 200 and len(again.json()["images"]) == 3

    fourth = await _upload(client, memory_storage, token, hw, SOLVE.id, 3)
    response = await _confirm(client, token, hw, SOLVE.id, fourth)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "answer_image_limit"
    assert await _image_keys(session_factory, hw, SOLVE.id) == keys

    # 删掉一张之后可以再传（同一个序号覆盖）。
    removed = await client.delete(
        f"/student/submissions/{hw.submission_id}/answers/{SOLVE.id}/images",
        params={"key": keys[1]},
        headers=auth(token),
    )
    assert removed.status_code == 200, removed.text
    assert [image["key"] for image in removed.json()["images"]] == [keys[0], keys[2]]
    retried = await _upload(client, memory_storage, token, hw, SOLVE.id, 1)
    response = await _confirm(client, token, hw, SOLVE.id, retried)
    assert response.status_code == 200, response.text
    assert await _image_keys(session_factory, hw, SOLVE.id) == [keys[0], keys[2], retried]

    # 作答视图里带着签好的照片。
    view = await client.get(f"/student/submissions/{hw.submission_id}", headers=auth(token))
    solve_item = next(item for item in view.json()["items"] if item["questionId"] == str(SOLVE.id))
    assert len(solve_item["answer"]["images"]) == 3


async def test_oversized_or_mismatched_image_is_rejected_and_deleted(
    client: AsyncClient,
    memory_storage: InMemoryStorage,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_student.token

    # 声明 11 MB 的票据直接 413。
    too_big = await client.post(
        "/files/upload-url",
        json=_ticket_body(hw.submission_id, SOLVE.id, 0, size=11 * 1024 * 1024),
        headers=auth(token),
    )
    assert too_big.status_code == 413, too_big.text

    # 票据声明得小、实际传了 11 MB：确认时 413，对象被删。
    big = await _upload(
        client, memory_storage, token, hw, SOLVE.id, 0, data=jpeg() + b"\0" * (11 * 1024 * 1024)
    )
    response = await _confirm(client, token, hw, SOLVE.id, big)
    assert response.status_code == 413, response.text
    assert response.json()["code"] == "payload_too_large"
    assert await memory_storage.stat(big, bucket=Bucket.UPLOADS) is None

    # 声明宽高与实际不符：422，对象被删。
    wrong = await _upload(client, memory_storage, token, hw, SOLVE.id, 1)
    response = await _confirm(client, token, hw, SOLVE.id, wrong, width=41)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "image_dimension_mismatch"
    assert await memory_storage.stat(wrong, bucket=Bucket.UPLOADS) is None

    # 还没传上来：409。
    ticket = await _ticket(client, token, hw.submission_id, SOLVE.id, 2)
    response = await _confirm(client, token, hw, SOLVE.id, ticket.json()["key"])
    assert response.status_code == 409 and response.json()["code"] == "upload_not_completed"

    # key 不属于这道题：422。
    other = await _upload(client, memory_storage, token, hw, SINGLE.id, 0)
    response = await _confirm(client, token, hw, SOLVE.id, other)
    assert response.status_code == 422 and response.json()["code"] == "invalid_storage_key"

    assert await _image_keys(session_factory, hw, SOLVE.id) is None


async def test_online_mode_rejects_images(
    client: AsyncClient,
    memory_storage: InMemoryStorage,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, answer_mode=AnswerMode.ONLINE
    )
    key = await _upload(client, memory_storage, seeded_student.token, hw, SOLVE.id, 0)
    response = await _confirm(client, seeded_student.token, hw, SOLVE.id, key)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_upload_ticket_role_gate(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
    seeded_questions: SeededQuestions,
    mint_token: MintTokenFn,
) -> None:
    """学生只许申请 ``submission`` 票据、非学生不许申请 ``submission`` 票据——都是 404。"""
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)

    teacher = await _ticket(client, mint_token(), hw.submission_id, SOLVE.id, 0)
    assert teacher.status_code == 404, teacher.text

    page_ticket = {
        "purpose": "page",
        "contentType": "image/jpeg",
        "size": 1000,
        "documentId": str(seeded_questions.document.id),
        "pageNumber": 1,
        "sha256": "a" * 64,
    }
    student_page = await client.post(
        "/files/upload-url", json=page_ticket, headers=auth(seeded_student.token)
    )
    assert student_page.status_code == 404, student_page.text
    teacher_page = await client.post("/files/upload-url", json=page_ticket, headers=auth(mint_token()))
    assert teacher_page.status_code == 200, teacher_page.text

    others = await _ticket(client, seeded_second_student.token, hw.submission_id, SOLVE.id, 0)
    assert others.status_code == 404, others.text


async def test_upload_ticket_requires_writable_submission(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    token = seeded_student.token
    late = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, due_at=now() - timedelta(minutes=1)
    )
    response = await _ticket(client, token, late.submission_id, SOLVE.id, 0)
    assert response.status_code == 409 and response.json()["code"] == "assignment_past_due"

    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    async with session_factory() as session:
        await session.execute(
            update(Assignment).where(Assignment.id == hw.assignment_id).values(status=AssignmentStatus.CLOSED)
        )
        await session.commit()
    response = await _ticket(client, token, hw.submission_id, SOLVE.id, 0)
    assert response.status_code == 409 and response.json()["code"] == "assignment_closed"

    done = await make_homework(
        session_factory, seeded_teacher, seeded_student, seeded_class, questions=(SINGLE,)
    )
    assert (
        await client.post(f"/student/submissions/{done.submission_id}/submit", headers=auth(token))
    ).status_code == 200
    response = await _ticket(client, token, done.submission_id, SINGLE.id, 0)
    assert response.status_code == 409 and response.json()["code"] == "resource_not_writable"


async def test_teacher_reads_photos_only_for_taught_classes(
    client: AsyncClient,
    memory_storage: InMemoryStorage,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
    seeded_school_admin: Any,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    key = await _upload(client, memory_storage, seeded_student.token, hw, SOLVE.id, 0)
    assert (await _confirm(client, seeded_student.token, hw, SOLVE.id, key)).status_code == 200

    async def read(token: str) -> Response:
        return await client.get("/files/url", params={"key": key}, headers=auth(token))

    assert (await read(mint_token())).status_code == 200  # 任教这个班
    assert (await read(seeded_student.token)).status_code == 200  # 学生本人
    for token in (
        mint_token(sub="u-teacher-second-demo"),  # 同校但不任教这个班
        mint_token(sub="u-school-admin-demo"),  # 学校管理员不开放答卷（R21）
        seeded_second_student.token,  # 别的学生
    ):
        response = await read(token)
        assert response.status_code == 404, response.text


async def test_student_cannot_sign_any_document_key(
    client: AsyncClient,
    seeded_student: SeededStudent,
    seeded_questions: SeededQuestions,
    mint_token: MintTokenFn,
) -> None:
    """R18：学生无权读 ``documents/`` 前缀——原卷（带答案）、页图、题图都 404；学生看题图只走服务端按提交
    归属签好的 URL。作答视图的题图 URL 里带着 documentId，原卷 key 又是固定路径，这条门必须在 ACL 里。
    """
    document_id = seeded_questions.document.id
    question_id = seeded_questions.questions[0].id
    keys = [
        f"documents/{document_id}/original/source.pdf",
        page_key(document_id, 1, "a" * 64, "png"),
        f"documents/{document_id}/crops/{question_id}/{uuid4()}.jpg",
    ]
    for key in keys:
        student = await client.get("/files/url", params={"key": key}, headers=auth(seeded_student.token))
        assert student.status_code == 404, (key, student.text)
        teacher = await client.get("/files/url", params={"key": key}, headers=auth(mint_token()))
        assert teacher.status_code == 200, (key, teacher.text)


async def test_ticket_for_already_attached_photo_is_409(
    client: AsyncClient,
    memory_storage: InMemoryStorage,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    """已确认的照片不能靠重新申请同一个槽位的票据悄悄覆盖（绕过确认时的图片校验）：要换图先删再传。"""
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    token = seeded_student.token
    key = await _upload(client, memory_storage, token, hw, SOLVE.id, 0)
    assert (await _confirm(client, token, hw, SOLVE.id, key)).status_code == 200

    again = await _ticket(client, token, hw.submission_id, SOLVE.id, 0)
    assert again.status_code == 409, again.text
    assert again.json()["code"] == "resource_not_writable"
    # 别的槽位照常可以申请。
    assert (await _ticket(client, token, hw.submission_id, SOLVE.id, 1)).status_code == 200

    removed = await client.delete(
        f"/student/submissions/{hw.submission_id}/answers/{SOLVE.id}/images",
        params={"key": key},
        headers=auth(token),
    )
    assert removed.status_code == 200
    assert (await _ticket(client, token, hw.submission_id, SOLVE.id, 0)).status_code == 200
