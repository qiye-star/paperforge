"""学生凭作业码领作业：只拿这一份（不进班级），教师可随时关闭。"""

from __future__ import annotations

from uuid import UUID

from httpx import AsyncClient, Response
from sqlalchemy import func, select, update

from jianti_adapters.db.enums import AssignmentStatus
from jianti_adapters.db.models.teaching import Assignment, ClassStudent, Submission, TeachingClass
from tests.api._student_env import SessionFactory, auth, make_homework
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher


async def _set(session_factory: SessionFactory, assignment_id: UUID, **values: object) -> str:
    async with session_factory() as session:
        await session.execute(update(Assignment).where(Assignment.id == assignment_id).values(**values))
        await session.commit()
        return (
            await session.execute(select(Assignment.assignment_code).where(Assignment.id == assignment_id))
        ).scalar_one()


async def _toggle(client: AsyncClient, token: str, assignment_id: UUID, *, enabled: bool) -> Response:
    url = f"/assignments/{assignment_id}/join-code"
    return await client.put(url, json={"enabled": enabled}, headers=auth(token))


async def _join(client: AsyncClient, token: str, code: str) -> tuple[int, dict[str, object]]:
    response = await client.post("/student/assignments/join", json={"code": code}, headers=auth(token))
    return response.status_code, response.json()


async def test_join_gets_only_that_assignment_and_not_the_class(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    code = await _set(session_factory, hw.assignment_id, join_code_enabled=True)

    # 小写、带空格与连字符也认
    messy = f" {code[:4].lower()}-{code[4:].lower()} "
    status, body = await _join(client, seeded_second_student.token, messy)
    assert status == 200, body
    assert body["alreadyJoined"] is False and body["assignmentId"] == str(hw.assignment_id)

    mine = await client.get("/student/assignments", headers=auth(seeded_second_student.token))
    assert [row["submissionId"] for row in mine.json()] == [body["submissionId"]]
    assert mine.json()[0]["status"] == "assigned"

    async with session_factory() as session:
        joined_classes = (
            await session.execute(
                select(func.count())
                .select_from(ClassStudent)
                .where(ClassStudent.student_id == seeded_second_student.student.id)
            )
        ).scalar_one()
        submission = (
            await session.execute(select(Submission).where(Submission.id == UUID(str(body["submissionId"]))))
        ).scalar_one()
    assert joined_classes == 0
    assert submission.class_id == seeded_class.id

    # 再领一次：幂等，还是同一份
    again_status, again = await _join(client, seeded_second_student.token, code)
    assert (
        again_status == 200
        and again["submissionId"] == body["submissionId"]
        and again["alreadyJoined"] is True
    )


async def test_already_assigned_student_gets_own_submission(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    code = await _set(session_factory, hw.assignment_id, join_code_enabled=True)
    status, body = await _join(client, seeded_student.token, code)
    assert status == 200
    assert body["submissionId"] == str(hw.submission_id) and body["alreadyJoined"] is True


async def test_disabled_closed_or_unknown_code_is_the_same_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    disabled = await _set(session_factory, hw.assignment_id, join_code_enabled=False)
    results = [await _join(client, seeded_second_student.token, disabled)]

    closed = await _set(
        session_factory, hw.assignment_id, join_code_enabled=True, status=AssignmentStatus.CLOSED
    )
    results.append(await _join(client, seeded_second_student.token, closed))
    results.append(await _join(client, seeded_second_student.token, "ZZZZZZZZ"))

    assert [status for status, _ in results] == [404, 404, 404]
    assert {str(body["code"]) for _, body in results} == {"assignment_code_invalid"}
    mine = await client.get("/student/assignments", headers=auth(seeded_second_student.token))
    assert mine.json() == []


async def test_teacher_toggles_join_code_and_existing_joiners_keep_their_work(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
    seeded_class: TeachingClass,
    mint_token: MintTokenFn,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    code = await _set(session_factory, hw.assignment_id, join_code_enabled=True)
    status, _ = await _join(client, seeded_second_student.token, code)
    assert status == 200

    off = await _toggle(client, mint_token(), hw.assignment_id, enabled=False)
    assert off.status_code == 200, off.text
    assert off.json()["joinCodeEnabled"] is False and off.json()["code"] == code

    # 关了之后：已领到的还在，新人领不到；再开就又能领
    mine = await client.get("/student/assignments", headers=auth(seeded_second_student.token))
    assert len(mine.json()) == 1
    assert (await _join(client, seeded_student.token, code))[0] == 404
    on = await _toggle(client, mint_token(), hw.assignment_id, enabled=True)
    assert on.json()["joinCodeEnabled"] is True


async def test_student_cannot_toggle_join_code(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> None:
    hw = await make_homework(session_factory, seeded_teacher, seeded_student, seeded_class)
    response = await _toggle(client, seeded_student.token, hw.assignment_id, enabled=True)
    assert response.status_code == 404
