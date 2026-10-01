"""``/classes`` 八个端点（docs/plan/13 Task 3，R17/R21）：教师班级管理——建班（创建者自动

成为 ``lead``）、改班、看班（列表 + 详情）、增删学生（按学号 upsert 花名册行）、关联/解除
学生账号、列出可关联的学生账号。鉴权：``Action.CLASS_MANAGE`` 教师 ◐ 仅任教班级，学校
管理员 ● 全部班级，学生 ○（一律 404）。
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.identity import User
from jianti_adapters.db.models.teaching import ClassStudent, ClassTeacher, Student, TeachingClass
from tests.api.conftest import MintTokenFn, SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _payload(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {"name": "七年级二班", "grade": "七年级", "subject": "数学", "schoolYear": "2026"}
    body.update(overrides)
    return body


async def _create(client: AsyncClient, token: str, **overrides: Any) -> Any:
    return await client.post("/classes", headers=_auth(token), json=_payload(**overrides))


# ── POST /classes ────────────────────────────────────────────────────────────


async def test_create_returns_201_and_creator_becomes_lead(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    response = await _create(client, token)

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["name"] == "七年级二班"
    assert body["studentCount"] == 0
    assert body["myRole"] == "lead"
    assert body["archived"] is False

    async with session_factory() as session:
        row = (
            await session.execute(select(ClassTeacher).where(ClassTeacher.class_id == UUID(body["id"])))
        ).scalar_one()
    assert row.user_id == seeded_teacher.user.id
    assert row.role.value == "lead"


async def test_create_duplicate_name_same_school_year_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    assert (await _create(client, token, name="撞名班")).status_code == 201

    response = await _create(client, token, name="撞名班")
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_create_duplicate_name_different_school_year_is_ok(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    assert (await _create(client, token, name="跨学年班", schoolYear="2025")).status_code == 201

    response = await _create(client, token, name="跨学年班", schoolYear="2026")
    assert response.status_code == 201, response.text


async def test_create_requires_auth(client: AsyncClient) -> None:
    response = await client.post("/classes", json=_payload())
    assert response.status_code == 401


# ── GET /classes、GET /classes/{id}：可见范围 ─────────────────────────────────


async def test_other_teacher_does_not_see_class_in_list_and_gets_404_on_detail(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
) -> None:
    other_token = mint_token(sub="u-teacher-second-demo")

    listed = await client.get("/classes", headers=_auth(other_token))
    assert listed.status_code == 200, listed.text
    assert str(seeded_class.id) not in {item["id"] for item in listed.json()}

    detail = await client.get(f"/classes/{seeded_class.id}", headers=_auth(other_token))
    assert detail.status_code == 404, detail.text


async def test_school_admin_sees_all_classes_with_null_my_role(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_class: TeachingClass,
) -> None:
    admin_token = mint_token(sub="u-school-admin-demo")

    listed = await client.get("/classes", headers=_auth(admin_token))
    assert listed.status_code == 200, listed.text
    assert str(seeded_class.id) in {item["id"] for item in listed.json()}

    detail = await client.get(f"/classes/{seeded_class.id}", headers=_auth(admin_token))
    assert detail.status_code == 200, detail.text
    assert detail.json()["myRole"] is None


async def test_student_role_gets_404_on_every_class_endpoint(
    client: AsyncClient, seeded_student: SeededStudent, seeded_class: TeachingClass
) -> None:
    headers = _auth(seeded_student.token)
    assert (await client.get("/classes", headers=headers)).status_code == 404
    assert (await client.get(f"/classes/{seeded_class.id}", headers=headers)).status_code == 404
    assert (await client.post("/classes", headers=headers, json=_payload())).status_code == 404
    assert (await client.get("/classes/student-accounts", headers=headers)).status_code == 404


async def test_get_class_detail_includes_students_with_seat_and_account(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    token = mint_token()
    response = await client.get(f"/classes/{seeded_class.id}", headers=_auth(token))

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["myRole"] == "lead"
    assert body["studentCount"] == 1
    assert len(body["students"]) == 1
    student = body["students"][0]
    assert student["id"] == str(seeded_student.student.id)
    assert student["studentNo"] == seeded_student.student.student_no
    assert student["seatNumber"] == "1"
    assert student["account"] == {
        "userId": str(seeded_student.user.id),
        "displayName": "示例学生",
        "email": "student@example.com",
    }


# ── PATCH /classes/{id} ───────────────────────────────────────────────────────


async def test_update_class_fields(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    klass = (await _create(client, token, name="改名前")).json()

    response = await client.patch(
        f"/classes/{klass['id']}", headers=_auth(token), json={"name": "改名后", "grade": "八年级"}
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["name"] == "改名后"
    assert body["grade"] == "八年级"
    assert body["subject"] == "数学"


async def test_update_class_to_duplicate_name_same_school_year_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    await _create(client, token, name="已占用")
    mine = (await _create(client, token, name="待改名")).json()

    response = await client.patch(f"/classes/{mine['id']}", headers=_auth(token), json={"name": "已占用"})

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "duplicate_name"


async def test_archived_class_hidden_by_default_shown_with_include_archived(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    created = (await _create(client, token, name="待归档班")).json()

    patched = await client.patch(f"/classes/{created['id']}", headers=_auth(token), json={"archived": True})
    assert patched.status_code == 200, patched.text
    assert patched.json()["archived"] is True

    default_list = await client.get("/classes", headers=_auth(token))
    assert created["id"] not in {item["id"] for item in default_list.json()}

    full_list = await client.get("/classes", headers=_auth(token), params={"includeArchived": "true"})
    assert created["id"] in {item["id"] for item in full_list.json()}


# ── POST /classes/{id}/students、DELETE .../students/{id} ────────────────────


async def test_add_class_student_201_then_duplicate_membership_is_409(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token()
    klass = (await _create(client, token)).json()

    response = await client.post(
        f"/classes/{klass['id']}/students",
        headers=_auth(token),
        json={"studentNo": "S9001", "name": "张三", "seatNumber": "1"},
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["studentNo"] == "S9001"
    assert body["name"] == "张三"
    assert body["seatNumber"] == "1"
    assert body["account"] is None

    duplicate = await client.post(
        f"/classes/{klass['id']}/students",
        headers=_auth(token),
        json={"studentNo": "S9001", "name": "张三"},
    )
    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["code"] == "duplicate_name"


async def test_add_class_student_with_existing_student_no_reuses_row_and_updates_name(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
) -> None:
    token = mint_token()
    class_a = (await _create(client, token, name="甲班")).json()
    class_b = (await _create(client, token, name="乙班")).json()

    first = await client.post(
        f"/classes/{class_a['id']}/students",
        headers=_auth(token),
        json={"studentNo": "S9002", "name": "旧名字"},
    )
    assert first.status_code == 201, first.text
    student_id = first.json()["id"]

    second = await client.post(
        f"/classes/{class_b['id']}/students",
        headers=_auth(token),
        json={"studentNo": "S9002", "name": "新名字"},
    )
    assert second.status_code == 201, second.text
    assert second.json()["id"] == student_id
    assert second.json()["name"] == "新名字"

    async with session_factory() as session:
        row = await session.get(Student, UUID(student_id))
    assert row is not None
    assert row.name == "新名字"


async def test_remove_class_student_204_and_students_row_remains(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    token = mint_token()

    response = await client.delete(
        f"/classes/{seeded_class.id}/students/{seeded_student.student.id}", headers=_auth(token)
    )
    assert response.status_code == 204, response.text

    async with session_factory() as session:
        membership = (
            await session.execute(
                select(ClassStudent).where(
                    ClassStudent.class_id == seeded_class.id,
                    ClassStudent.student_id == seeded_student.student.id,
                )
            )
        ).scalar_one_or_none()
        student_row = await session.get(Student, seeded_student.student.id)
    assert membership is None
    assert student_row is not None


# ── GET /classes/student-accounts ─────────────────────────────────────────────


async def test_list_student_accounts_only_role_student_with_linked_student_id(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
) -> None:
    token = mint_token()
    response = await client.get("/classes/student-accounts", headers=_auth(token))

    assert response.status_code == 200, response.text
    by_user = {item["userId"]: item for item in response.json()}
    assert str(seeded_teacher.user.id) not in by_user
    assert by_user[str(seeded_student.user.id)]["linkedStudentId"] == str(seeded_student.student.id)
    assert by_user[str(seeded_second_student.user.id)]["linkedStudentId"] == str(
        seeded_second_student.student.id
    )


# ── PUT /classes/{id}/students/{id}/account ───────────────────────────────────


async def test_link_conflict_teacher_account_and_unlink_student_account(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
) -> None:
    token = mint_token()

    unlink = await client.put(
        f"/classes/{seeded_class.id}/students/{seeded_student.student.id}/account",
        headers=_auth(token),
        json={"userId": None},
    )
    assert unlink.status_code == 200, unlink.text
    assert unlink.json()["account"] is None

    added = await client.post(
        f"/classes/{seeded_class.id}/students",
        headers=_auth(token),
        json={"studentNo": "S9003", "name": "李四"},
    )
    assert added.status_code == 201, added.text
    new_student_id = added.json()["id"]

    linked = await client.put(
        f"/classes/{seeded_class.id}/students/{new_student_id}/account",
        headers=_auth(token),
        json={"userId": str(seeded_student.user.id)},
    )
    assert linked.status_code == 200, linked.text
    assert linked.json()["account"] == {
        "userId": str(seeded_student.user.id),
        "displayName": "示例学生",
        "email": "student@example.com",
    }

    conflict = await client.put(
        f"/classes/{seeded_class.id}/students/{new_student_id}/account",
        headers=_auth(token),
        json={"userId": str(seeded_second_student.user.id)},
    )
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "student_account_linked"

    not_a_student = await client.put(
        f"/classes/{seeded_class.id}/students/{new_student_id}/account",
        headers=_auth(token),
        json={"userId": str(seeded_teacher.user.id)},
    )
    assert not_a_student.status_code == 404, not_a_student.text


# ── 跨班接管（终审 A-I2）与越权矩阵（T3 遗留）────────────────────────────────────

_SECOND_TEACHER = "u-teacher-second-demo"
_SCHOOL_ADMIN = "u-school-admin-demo"


async def _student_state(
    session_factory: SessionFactory, student_id: UUID
) -> tuple[str, UUID | None, set[UUID]]:
    async with session_factory() as session:
        row = await session.get(Student, student_id)
        assert row is not None
        class_ids = set(
            (
                await session.execute(
                    select(ClassStudent.class_id).where(ClassStudent.student_id == student_id)
                )
            ).scalars()
        )
        return row.name, row.user_id, class_ids


async def test_other_teacher_cannot_rename_a_student_enrolled_in_classes_they_do_not_teach(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    """教师 B 用 A 班学生的学号往自己班里加人：改名 → 409 ``duplicate_name``、姓名不变、也没加进 B 班；
    同名 → 只是把这条花名册行加进 B 班（名字不动）。
    """
    b_token = mint_token(sub=_SECOND_TEACHER)
    class_b = (await _create(client, b_token, name="乙班")).json()
    url = f"/classes/{class_b['id']}/students"

    renamed = await client.post(
        url, headers=_auth(b_token), json={"studentNo": "S0001", "name": "被改的名字"}
    )
    assert renamed.status_code == 409, renamed.text
    assert renamed.json()["code"] == "duplicate_name"
    assert await _student_state(session_factory, seeded_student.student.id) == (
        "演示学生",
        seeded_student.user.id,
        {seeded_class.id},
    )

    same = await client.post(url, headers=_auth(b_token), json={"studentNo": "S0001", "name": "演示学生"})
    assert same.status_code == 201, same.text
    assert same.json()["id"] == str(seeded_student.student.id)
    assert await _student_state(session_factory, seeded_student.student.id) == (
        "演示学生",
        seeded_student.user.id,
        {seeded_class.id, UUID(class_b["id"])},
    )


async def test_school_admin_may_rename_through_upsert(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    admin_token = mint_token(sub=_SCHOOL_ADMIN)
    klass = (await _create(client, admin_token, name="管理员建的班")).json()
    response = await client.post(
        f"/classes/{klass['id']}/students",
        headers=_auth(admin_token),
        json={"studentNo": "S0001", "name": "更正后的名字"},
    )
    assert response.status_code == 201, response.text
    assert (await _student_state(session_factory, seeded_student.student.id))[0] == "更正后的名字"


async def test_relinking_an_already_linked_student_needs_every_class_or_school_admin(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_school_admin: User,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
    seeded_second_student: SeededStudent,
) -> None:
    """学生行已关联账号：改关联 / 解除要求任教该学生所在的**每一个**班（或是学校管理员），否则 404——
    否则任何一个班的老师把学号加进自己班，就能把这名学生的全部作业历史转给另一个账号。
    """
    a_token = mint_token()
    b_token = mint_token(sub=_SECOND_TEACHER)
    admin_token = mint_token(sub=_SCHOOL_ADMIN)
    student_id = seeded_student.student.id

    # 先解开第二名学生的账号，让它成为一个「空闲」的学生账号，供改关联用。
    async with session_factory() as session:
        other = await session.get(Student, seeded_second_student.student.id)
        assert other is not None
        other.user_id = None
        await session.commit()
    spare = str(seeded_second_student.user.id)

    class_b = (await _create(client, b_token, name="乙班")).json()
    joined = await client.post(
        f"/classes/{class_b['id']}/students",
        headers=_auth(b_token),
        json={"studentNo": "S0001", "name": "演示学生"},
    )
    assert joined.status_code == 201, joined.text

    b_url = f"/classes/{class_b['id']}/students/{student_id}/account"
    a_url = f"/classes/{seeded_class.id}/students/{student_id}/account"
    # B 不任教 A 班；A 也不任教 B 班——两边都不能单方面改。
    for token, url in ((b_token, b_url), (a_token, a_url)):
        for body in ({"userId": None}, {"userId": spare}):
            response = await client.put(url, headers=_auth(token), json=body)
            assert response.status_code == 404, (url, body, response.text)
    assert (await _student_state(session_factory, student_id))[1] == seeded_student.user.id

    # 关联到它现在的账号是空操作，不算「改」。
    same = await client.put(b_url, headers=_auth(b_token), json={"userId": str(seeded_student.user.id)})
    assert same.status_code == 200, same.text

    # 学校管理员可以。
    moved = await client.put(a_url, headers=_auth(admin_token), json={"userId": spare})
    assert moved.status_code == 200, moved.text
    assert (await _student_state(session_factory, student_id))[1] == seeded_second_student.user.id

    # B 把学生移出自己班之后，A 任教这名学生的全部班级，可以改回去 / 解除。
    removed = await client.delete(f"/classes/{class_b['id']}/students/{student_id}", headers=_auth(b_token))
    assert removed.status_code == 204, removed.text
    back = await client.put(a_url, headers=_auth(a_token), json={"userId": str(seeded_student.user.id)})
    assert back.status_code == 200, back.text
    unlinked = await client.put(a_url, headers=_auth(a_token), json={"userId": None})
    assert unlinked.status_code == 200, unlinked.text
    assert unlinked.json()["account"] is None

    # 从未关联 → 关联：沿用原规则（在本班即可）。
    first_link = await client.put(a_url, headers=_auth(a_token), json={"userId": spare})
    assert first_link.status_code == 200, first_link.text


async def test_non_teaching_teacher_gets_404_on_every_class_write(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    headers = _auth(mint_token(sub=_SECOND_TEACHER))
    base = f"/classes/{seeded_class.id}"
    student_id = seeded_student.student.id
    responses = [
        await client.patch(base, headers=headers, json={"name": "被改的班名"}),
        await client.post(f"{base}/students", headers=headers, json={"studentNo": "S7777", "name": "新人"}),
        await client.delete(f"{base}/students/{student_id}", headers=headers),
        await client.put(f"{base}/students/{student_id}/account", headers=headers, json={"userId": None}),
    ]
    assert [response.status_code for response in responses] == [404, 404, 404, 404]
    async with session_factory() as session:
        klass = await session.get(TeachingClass, seeded_class.id)
        assert klass is not None
        assert klass.name == "七年级一班"
        created = await session.execute(select(Student).where(Student.student_no == "S7777"))
        assert created.scalar_one_or_none() is None
    assert await _student_state(session_factory, student_id) == (
        "演示学生",
        seeded_student.user.id,
        {seeded_class.id},
    )


async def test_cross_class_student_id_is_404_on_remove_and_link(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    """路径里的班是我任教的、``studentId`` 却是别的班的学生 → 404（我自己的另一个班、别人的班各一次）。"""
    student_id = seeded_student.student.id
    for index, token in enumerate((mint_token(), mint_token(sub=_SECOND_TEACHER))):
        mine = (await _create(client, token, name=f"空班{index}")).json()
        base = f"/classes/{mine['id']}/students/{student_id}"
        removed = await client.delete(base, headers=_auth(token))
        linked = await client.put(f"{base}/account", headers=_auth(token), json={"userId": None})
        assert (removed.status_code, linked.status_code) == (404, 404), (removed.text, linked.text)
    assert await _student_state(session_factory, student_id) == (
        "演示学生",
        seeded_student.user.id,
        {seeded_class.id},
    )
