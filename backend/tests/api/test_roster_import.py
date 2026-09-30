"""``POST /classes/{classId}/roster/import``（阶段 14 C2，docs/plan/14 R8/R9）。

SQLite 内存库 + ``FakeCasdoorAdmin``。覆盖：dryRun 不写库、名册模式、账号模式（一次性密码 / 重复导入不重建 /
Casdoor 中途失败只提交成功的行 / 未配置 503）、座号更新、改名冲突（``rename_not_allowed``）、全部行错误、权限
（其他教师 / 学生 / 跨租户 404）、2MB 上限，以及 13 遗留的 ``addClassStudent`` 409 ``extra.reason``。
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin
from jianti_adapters.db.enums import ClassTeacherRole, MembershipRole
from jianti_adapters.db.models.identity import AuditLog, TenantMember, User
from jianti_adapters.db.models.teaching import ClassStudent, ClassTeacher, Student, TeachingClass
from jianti_api.deps import get_casdoor_admin
from jianti_api.main import app
from jianti_core.errors import CasdoorAdminError
from tests.api.conftest import BIZ_ORG, MintTokenFn, SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest_asyncio.fixture(loop_scope="session")
async def fake_casdoor() -> AsyncIterator[FakeCasdoorAdmin]:
    fake = FakeCasdoorAdmin()
    app.dependency_overrides[get_casdoor_admin] = lambda: fake
    yield fake
    app.dependency_overrides.pop(get_casdoor_admin, None)


async def _upload(
    client: AsyncClient,
    token: str,
    class_id: UUID,
    csv_text: str | bytes,
    *,
    mode: str | None = None,
    dry_run: bool | None = None,
) -> Any:
    data: dict[str, str] = {}
    if mode is not None:
        data["mode"] = mode
    if dry_run is not None:
        data["dryRun"] = "true" if dry_run else "false"
    content = csv_text.encode("utf-8") if isinstance(csv_text, str) else csv_text
    return await client.post(
        f"/classes/{class_id}/roster/import",
        headers=_auth(token),
        files={"file": ("roster.csv", content, "text/csv")},
        data=data,
    )


async def _students(session_factory: SessionFactory, tenant_id: UUID) -> dict[str, Student]:
    async with session_factory() as session:
        rows = (await session.execute(select(Student).where(Student.tenant_id == tenant_id))).scalars()
        return {s.student_no: s for s in rows}


async def _seat(session_factory: SessionFactory, class_id: UUID, student_id: UUID) -> str | None:
    async with session_factory() as session:
        return (
            await session.execute(
                select(ClassStudent.seat_number).where(
                    ClassStudent.class_id == class_id, ClassStudent.student_id == student_id
                )
            )
        ).scalar_one_or_none()


# ── dryRun ───────────────────────────────────────────────────────────────────


async def test_dry_run_valid_file(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    token = mint_token()
    csv_text = "学号,姓名,座号\nS0001,演示学生,9\nN100,新生甲,1\nN101,新生乙,2\n"
    response = await _upload(client, token, seeded_class.id, csv_text, mode="account", dry_run=True)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["valid"] is True
    assert body["dryRun"] is True
    assert body["willCreate"] == 2
    assert body["willUpdate"] == 1  # S0001 座号 1 -> 9
    assert body["willCreateAccounts"] == 2  # S0001 已有账号
    assert [(r["studentNo"], r["action"]) for r in body["rows"]] == [
        ("S0001", "update"),
        ("N100", "create"),
        ("N101", "create"),
    ]
    assert body["errors"] == [] and body["accounts"] == []
    # 没有写任何东西，也没碰 Casdoor
    students = await _students(session_factory, seeded_teacher.home_tenant.id)
    assert set(students) == {"S0001"}
    assert fake_casdoor.calls == []


async def test_dry_run_with_errors_is_200_and_lists_all_errors(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_class: TeachingClass
) -> None:
    csv_text = "学号,姓名\n,无学号\nA1,\nA2,丙\nA2,重复\n"
    response = await _upload(client, mint_token(), seeded_class.id, csv_text, dry_run=True)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["valid"] is False
    assert [(e["line"], e["field"], e["code"]) for e in body["errors"]] == [
        (2, "studentNo", "required"),
        (3, "name", "required"),
        (5, "studentNo", "duplicate_student_no"),
    ]
    assert body["errors"][0]["message"].startswith("第 2 行：")


# ── 名册模式 ─────────────────────────────────────────────────────────────────


async def test_roster_mode_creates_students_and_updates_seat(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    csv_text = "学号,姓名,座号\nS0001,演示学生,9\nN100,新生甲,1\nN101,新生乙,\n"
    response = await _upload(client, mint_token(), seeded_class.id, csv_text)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["valid"] is True and body["dryRun"] is False
    assert body["createdCount"] == 2 and body["updatedCount"] == 1
    assert body["accounts"] == []

    students = await _students(session_factory, seeded_teacher.home_tenant.id)
    assert set(students) == {"S0001", "N100", "N101"}
    assert students["N100"].user_id is None
    assert await _seat(session_factory, seeded_class.id, seeded_student.student.id) == "9"
    assert await _seat(session_factory, seeded_class.id, students["N100"].id) == "1"
    assert await _seat(session_factory, seeded_class.id, students["N101"].id) is None

    # 再导入一遍：没有变化，不报错
    again = await _upload(client, mint_token(), seeded_class.id, csv_text)
    assert again.status_code == 200, again.text
    assert again.json()["createdCount"] == 0 and again.json()["updatedCount"] == 0

    async with session_factory() as session:
        audits = (
            (await session.execute(select(AuditLog).where(AuditLog.action == "roster.import")))
            .scalars()
            .all()
        )
    assert len(audits) == 2
    assert audits[0].detail["created"] == 2 and "N100" not in str(audits[0].detail)


async def test_empty_seat_does_not_clear_existing_seat(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    response = await _upload(client, mint_token(), seeded_class.id, "学号,姓名,座号\nS0001,演示学生,\n")
    assert response.status_code == 200, response.text
    assert await _seat(session_factory, seeded_class.id, seeded_student.student.id) == "1"


async def test_invalid_file_is_422_roster_invalid_with_all_errors_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
) -> None:
    csv_text = "学号,姓名\nOK1,好\n,坏\nOK2,\n"
    response = await _upload(client, mint_token(), seeded_class.id, csv_text)
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "roster_invalid"
    assert [(e["line"], e["code"]) for e in body["extra"]["errors"]] == [(3, "required"), (4, "required")]
    assert "OK1" not in await _students(session_factory, seeded_teacher.home_tenant.id)


async def test_missing_columns_and_header_only_are_reported(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_class: TeachingClass
) -> None:
    token = mint_token()
    response = await _upload(client, token, seeded_class.id, "座号\n1\n")
    assert response.status_code == 422
    assert {e["code"] for e in response.json()["extra"]["errors"]} == {"missing_column"}
    response = await _upload(client, token, seeded_class.id, "学号,姓名\n")
    assert response.status_code == 422
    assert response.json()["extra"]["errors"][0]["code"] == "no_data_rows"


async def test_missing_file_is_validation_error(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_class: TeachingClass
) -> None:
    response = await client.post(
        f"/classes/{seeded_class.id}/roster/import", headers=_auth(mint_token()), data={"mode": "roster"}
    )
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


async def test_bad_mode_is_validation_error(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_class: TeachingClass
) -> None:
    response = await _upload(client, mint_token(), seeded_class.id, "学号,姓名\nA,b\n", mode="nope")
    assert response.status_code == 422
    assert response.json()["code"] == "validation_failed"


async def test_file_over_2mb_is_413(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded_class: TeachingClass
) -> None:
    big = b"a" * (2 * 1024 * 1024 + 1)
    response = await _upload(client, mint_token(), seeded_class.id, big)
    assert response.status_code == 413, response.text
    assert response.json()["code"] == "payload_too_large"


async def test_gbk_file_is_accepted(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
) -> None:
    response = await _upload(client, mint_token(), seeded_class.id, "学号,姓名\nG1,张三\n".encode("gbk"))
    assert response.status_code == 200, response.text
    assert (await _students(session_factory, seeded_teacher.home_tenant.id))["G1"].name == "张三"


# ── 改名冲突 / 已有学生 ──────────────────────────────────────────────────────


async def _other_class_with_student(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher, seeded_second_teacher: User
) -> tuple[TeachingClass, Student]:
    """第二位教师任教的另一个班，班里有学号 X500「外班生」。"""
    async with session_factory() as session:
        klass = TeachingClass(
            tenant_id=seeded_teacher.home_tenant.id,
            name="别人的班",
            grade="七年级",
            subject="语文",
            school_year="2026",
        )
        session.add(klass)
        await session.flush()
        student = Student(tenant_id=seeded_teacher.home_tenant.id, student_no="X500", name="外班生")
        session.add(student)
        await session.flush()
        session.add(
            ClassTeacher(
                tenant_id=seeded_teacher.home_tenant.id,
                class_id=klass.id,
                user_id=seeded_second_teacher.id,
                role=ClassTeacherRole.LEAD,
            )
        )
        session.add(
            ClassStudent(
                tenant_id=seeded_teacher.home_tenant.id,
                class_id=klass.id,
                student_id=student.id,
                seat_number="3",
            )
        )
        await session.commit()
        return klass, student


async def test_rename_of_student_managed_elsewhere_is_row_error(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
) -> None:
    other_class, other_student = await _other_class_with_student(
        session_factory, seeded_teacher, seeded_second_teacher
    )
    token = mint_token()
    csv_text = "学号,姓名\nX500,改了名字\nN1,新生\n"

    dry = await _upload(client, token, seeded_class.id, csv_text, dry_run=True)
    assert dry.status_code == 200
    assert dry.json()["valid"] is False
    error = dry.json()["errors"][0]
    assert (error["line"], error["code"], error["reason"]) == (2, "rename_not_allowed", "rename_not_allowed")

    real = await _upload(client, token, seeded_class.id, csv_text)
    assert real.status_code == 422
    assert real.json()["extra"]["errors"][0]["reason"] == "rename_not_allowed"
    students = await _students(session_factory, seeded_teacher.home_tenant.id)
    assert students["X500"].name == "外班生"
    assert "N1" not in students  # 整个导入没写

    # 同名则只是加入本班，不算改名
    ok = await _upload(client, token, seeded_class.id, "学号,姓名,座号\nX500,外班生,7\n")
    assert ok.status_code == 200, ok.text
    assert ok.json()["createdCount"] == 1  # joined
    assert await _seat(session_factory, seeded_class.id, other_student.id) == "7"
    assert await _seat(session_factory, other_class.id, other_student.id) == "3"


async def test_school_admin_may_rename_student(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_school_admin: User,
    seeded_class: TeachingClass,
) -> None:
    await _other_class_with_student(session_factory, seeded_teacher, seeded_second_teacher)
    admin_token = mint_token(sub="u-school-admin-demo")
    response = await _upload(client, admin_token, seeded_class.id, "学号,姓名\nX500,校管改名\n")
    assert response.status_code == 200, response.text
    assert (await _students(session_factory, seeded_teacher.home_tenant.id))["X500"].name == "校管改名"


async def test_add_class_student_409_carries_reason(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
) -> None:
    token = mint_token()
    dup = await client.post(
        f"/classes/{seeded_class.id}/students",
        headers=_auth(token),
        json={"studentNo": "S0001", "name": "演示学生"},
    )
    assert dup.status_code == 409
    assert dup.json()["extra"]["reason"] == "duplicate_in_class"

    await _other_class_with_student(session_factory, seeded_teacher, seeded_second_teacher)
    mismatch = await client.post(
        f"/classes/{seeded_class.id}/students",
        headers=_auth(token),
        json={"studentNo": "X500", "name": "别的名字"},
    )
    assert mismatch.status_code == 409
    assert mismatch.json()["extra"]["reason"] == "name_mismatch"


# ── 账号模式 ─────────────────────────────────────────────────────────────────


async def test_account_mode_creates_accounts_once(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    seeded_student: SeededStudent,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    token = mint_token()
    csv_text = "学号,姓名,座号\nS0001,演示学生,1\nN100,新生甲,2\nN101,新生乙,3\n"
    response = await _upload(client, token, seeded_class.id, csv_text, mode="account")
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    tenant_short = seeded_teacher.home_tenant.id.hex[:8]
    assert [(a["studentNo"], a["username"]) for a in body["accounts"]] == [
        ("N100", f"{tenant_short}-N100"),
        ("N101", f"{tenant_short}-N101"),
    ]
    passwords = {a["studentNo"]: a["initialPassword"] for a in body["accounts"]}
    assert all(len(p) >= 12 for p in passwords.values())
    assert body["skipped"] == [{"studentNo": "S0001", "reason": "already_linked"}]
    assert body["failed"] == []

    # Casdoor 收到的是业务池组织 + 相同密码，本地写了 user / member / 关联
    creates = fake_casdoor.calls_named("create_user")
    assert {c["username"] for c in creates} == {f"{tenant_short}-N100", f"{tenant_short}-N101"}
    assert all(c["organization"] == BIZ_ORG for c in creates)
    assert {c["password"] for c in creates} == set(passwords.values())
    students = await _students(session_factory, seeded_teacher.home_tenant.id)
    async with session_factory() as session:
        for student_no in ("N100", "N101"):
            user = await session.get(User, students[student_no].user_id)
            assert user is not None and user.pool.value == "biz"
            member = await session.get(TenantMember, (seeded_teacher.home_tenant.id, user.id))
            assert member is not None and member.role is MembershipRole.STUDENT
            assert member.status.value == "active"
        audit_row = (
            await session.execute(select(AuditLog).where(AuditLog.action == "roster.import"))
        ).scalar_one()
    # 密码不进审计、不进库
    assert not any(p in str(audit_row.detail) for p in passwords.values())
    assert audit_row.detail["accountsCreated"] == 2

    # 重新导入：不重建账号，也不再返回密码
    fake_casdoor.calls.clear()
    again = await _upload(client, token, seeded_class.id, csv_text, mode="account")
    assert again.status_code == 200, again.text
    assert again.json()["accounts"] == []
    assert {n["reason"] for n in again.json()["skipped"]} == {"already_linked"}
    assert len(again.json()["skipped"]) == 3
    assert fake_casdoor.calls_named("create_user") == []

    async with session_factory() as session:
        total = (await session.execute(select(func.count()).select_from(User))).scalar_one()
    assert total >= 3  # 教师 + 演示学生 + 2 个新账号（其余夹具视测试而定）


async def test_account_mode_unconfigured_casdoor_is_503_and_writes_nothing(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
) -> None:
    # 不装 fake_casdoor：默认依赖在未配置管理凭据时返回桩
    response = await _upload(
        client, mint_token(), seeded_class.id, "学号,姓名\nN100,新生甲\n", mode="account"
    )
    assert response.status_code == 503, response.text
    assert response.json()["code"] == "casdoor_admin_unavailable"
    assert "N100" not in await _students(session_factory, seeded_teacher.home_tenant.id)


async def test_account_mode_casdoor_failure_commits_only_successes(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    tenant_short = seeded_teacher.home_tenant.id.hex[:8]
    # N101 的用户名已被占用（同名 create_user 会失败），且邮箱不同 -> find 不到 -> create 失败
    fake_casdoor.users[(BIZ_ORG, f"{tenant_short}-N101")] = {
        "id": str(uuid4()),
        "email": "other@example.com",
        "display_name": "占位",
        "forbidden": False,
    }
    csv_text = "学号,姓名\nN100,甲\nN101,乙\nN102,丙\n"
    response = await _upload(client, mint_token(), seeded_class.id, csv_text, mode="account")
    assert response.status_code == 200, response.text
    body = response.json()
    assert [a["studentNo"] for a in body["accounts"]] == ["N100", "N102"]
    assert body["failed"] == [{"studentNo": "N101", "reason": "casdoor_failed"}]
    students = await _students(session_factory, seeded_teacher.home_tenant.id)
    assert {"N100", "N102"} <= set(students) and "N101" not in students
    assert students["N100"].user_id is not None


async def test_account_mode_whole_casdoor_outage_writes_no_rows(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_class: TeachingClass,
    fake_casdoor: FakeCasdoorAdmin,
) -> None:
    fake_casdoor.fail_with = CasdoorAdminError()
    response = await _upload(
        client, mint_token(), seeded_class.id, "学号,姓名\nN100,甲\nN101,乙\n", mode="account"
    )
    assert response.status_code == 200, response.text
    assert [f["reason"] for f in response.json()["failed"]] == ["casdoor_failed", "casdoor_failed"]
    assert response.json()["accounts"] == []
    assert set(await _students(session_factory, seeded_teacher.home_tenant.id)).isdisjoint({"N100", "N101"})


# ── 权限 ─────────────────────────────────────────────────────────────────────


async def test_other_teacher_gets_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: User,
    seeded_class: TeachingClass,
) -> None:
    response = await _upload(
        client, mint_token(sub="u-teacher-second-demo"), seeded_class.id, "学号,姓名\nA,b\n"
    )
    assert response.status_code == 404


async def test_student_gets_404(
    client: AsyncClient, seeded_student: SeededStudent, seeded_class: TeachingClass
) -> None:
    response = await _upload(client, seeded_student.token, seeded_class.id, "学号,姓名\nA,b\n")
    assert response.status_code == 404


async def test_unknown_class_and_unauthenticated(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    assert (await _upload(client, mint_token(), uuid4(), "学号,姓名\nA,b\n")).status_code == 404
    response = await client.post(
        f"/classes/{uuid4()}/roster/import", files={"file": ("r.csv", b"a", "text/csv")}
    )
    assert response.status_code == 401


async def test_cross_tenant_class_is_404_for_teacher_and_school_admin(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
) -> None:
    async with session_factory() as session:
        foreign = TeachingClass(
            tenant_id=seeded_teacher.other_tenant.id,
            name="他校班",
            grade="七年级",
            subject="数学",
            school_year="2026",
        )
        session.add(foreign)
        await session.commit()
        foreign_id = foreign.id
    csv_text = "学号,姓名\nA,b\n"
    assert (await _upload(client, mint_token(), foreign_id, csv_text)).status_code == 404
    admin_token = mint_token(sub="u-school-admin-demo")
    assert (await _upload(client, admin_token, foreign_id, csv_text)).status_code == 404


async def test_school_admin_can_import_into_any_class(
    client: AsyncClient,
    mint_token: MintTokenFn,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_class: TeachingClass,
) -> None:
    admin_token = mint_token(sub="u-school-admin-demo")
    response = await _upload(client, admin_token, seeded_class.id, "学号,姓名\nA1,甲\n")
    assert response.status_code == 200, response.text
    assert "A1" in await _students(session_factory, seeded_teacher.home_tenant.id)
