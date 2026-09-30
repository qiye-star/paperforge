"""阶段 14 R2：人员与班级关系图 ``GET /platform/tenants/{id}/people`` 与 ``GET /school/people``。

SQLite 内存库；两个端点返回同一 schema。
"""

from __future__ import annotations

from typing import Any
from uuid import uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    ClassTeacherRole,
    MembershipRole,
    MembershipStatus,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_adapters.db.models.teaching import ClassStudent, ClassTeacher, Student, TeachingClass
from jianti_core.types import PLATFORM_TENANT_ID
from tests.api.conftest import OPS_AUD, OPS_ORG, MintTokenFn, SeededStudent, SeededTeacher

pytestmark = pytest.mark.usefixtures("patch_session_scope")

SessionFactory = async_sessionmaker[AsyncSession]


def _ops(mint_token: MintTokenFn) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {mint_token(sub='u-ops-admin', organization=OPS_ORG, audience=OPS_AUD)}"
    }


def _biz(mint_token: MintTokenFn, user: User) -> dict[str, str]:
    return {"Authorization": f"Bearer {mint_token(sub=user.casdoor_id)}"}


async def _add_user(
    factory: SessionFactory,
    tenant: Tenant,
    key: str,
    role: MembershipRole,
    status: MembershipStatus = MembershipStatus.ACTIVE,
) -> User:
    async with factory() as session:
        user = User(
            casdoor_id=f"u-{key}",
            email=f"{key}@example.com",
            display_name=f"名-{key}",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(user)
        await session.flush()
        session.add(TenantMember(tenant_id=tenant.id, user_id=user.id, role=role, status=status))
        await session.commit()
        return user


async def _ensure_ops_user(factory: SessionFactory) -> None:
    async with factory() as session:
        exists = (
            await session.execute(select(User.id).where(User.casdoor_id == "u-ops-admin"))
        ).scalar_one_or_none()
        if exists is None:
            session.add(
                User(
                    casdoor_id="u-ops-admin",
                    email="ops@example.com",
                    display_name="示例运营",
                    pool=UserPool.OPS,
                    status=UserStatus.ACTIVE,
                )
            )
            await session.commit()


class Graph:
    def __init__(self, tenant: Tenant, admin: User, teacher: User, teacher2: User, disabled: User) -> None:
        self.tenant = tenant
        self.admin = admin
        self.teacher = teacher
        self.teacher2 = teacher2
        self.disabled = disabled
        self.class1: TeachingClass
        self.class2: TeachingClass
        self.archived: TeachingClass


@pytest_asyncio.fixture(loop_scope="session")
async def graph(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_second_teacher: User,
    seeded_student: SeededStudent,
    seeded_class: TeachingClass,
) -> Graph:
    """一中：1 校管、2 教师 + 1 停用教师、1 关联账号学生；班一（教师一 lead、教师二 assistant，班主任=教师一，
    含关联学生 + 一名纯花名册学生）、班二（无人任教、空）、已归档班（教师一任教）。"""
    tenant = seeded_teacher.home_tenant
    disabled = await _add_user(
        session_factory, tenant, "gone", MembershipRole.TEACHER, MembershipStatus.DISABLED
    )
    g = Graph(tenant, seeded_school_admin, seeded_teacher.user, seeded_second_teacher, disabled)
    async with session_factory() as session:
        klass1 = await session.get(TeachingClass, seeded_class.id)
        assert klass1 is not None
        klass1.head_teacher_id = seeded_teacher.user.id
        roster = Student(tenant_id=tenant.id, student_no="R0001", name="花名册学生")
        klass2 = TeachingClass(tenant_id=tenant.id, name="七年级二班", grade="七年级", school_year="2026")
        old = TeachingClass(
            tenant_id=tenant.id, name="六年级旧班", grade="六年级", school_year="2025", archived=True
        )
        session.add_all([roster, klass2, old])
        await session.flush()
        session.add_all(
            [
                ClassStudent(tenant_id=tenant.id, class_id=klass1.id, student_id=roster.id),
                ClassTeacher(
                    tenant_id=tenant.id,
                    class_id=klass1.id,
                    user_id=seeded_second_teacher.id,
                    role=ClassTeacherRole.ASSISTANT,
                ),
                ClassTeacher(
                    tenant_id=tenant.id,
                    class_id=old.id,
                    user_id=seeded_teacher.user.id,
                    role=ClassTeacherRole.LEAD,
                ),
            ]
        )
        await session.commit()
        await session.refresh(klass1)
        await session.refresh(klass2)
        await session.refresh(old)
        g.class1, g.class2, g.archived = klass1, klass2, old
    return g


def _by(items: list[dict[str, Any]], key: str, value: Any) -> dict[str, Any]:
    return next(i for i in items if i[key] == value)


def _assert_graph(body: dict[str, Any], g: Graph, *, archived: bool) -> None:
    members = body["members"]
    assert {(m["role"], m["displayName"]) for m in members} >= {
        ("school_admin", "示例校管"),
        ("teacher", "示例教师"),
        ("teacher", "示例教师二"),
        ("student", "示例学生"),
    }
    gone = _by(members, "userId", str(g.disabled.id))
    assert gone["status"] == "disabled"
    assert gone["email"] == "gone@example.com"
    assert body["truncated"] is False

    classes = {c["name"]: c for c in body["classes"]}
    assert ("六年级旧班" in classes) is archived
    c1 = classes["七年级一班"]
    assert c1["headTeacherId"] == str(g.teacher.id)
    assert c1["studentCount"] == 2
    assert c1["linkedStudentCount"] == 1
    assert c1["archived"] is False
    c2 = classes["七年级二班"]
    assert (c2["studentCount"], c2["linkedStudentCount"], c2["headTeacherId"]) == (0, 0, None)

    links = {(t["userId"], t["classId"]): t for t in body["teacherClasses"]}
    lead = links[(str(g.teacher.id), str(g.class1.id))]
    assert (lead["role"], lead["isHead"]) == ("lead", True)
    asst = links[(str(g.teacher2.id), str(g.class1.id))]
    assert (asst["role"], asst["isHead"]) == ("assistant", False)
    assert ((str(g.teacher.id), str(g.archived.id)) in links) is archived

    counts = body["counts"]
    assert counts["admins"] == 1
    assert counts["teachers"] == 3  # 含停用教师
    assert counts["studentsWithAccount"] == 1
    assert counts["studentsRosterOnly"] == 1
    assert counts["classes"] == len(body["classes"]) == (3 if archived else 2)


async def test_school_people_graph(client: AsyncClient, mint_token: MintTokenFn, graph: Graph) -> None:
    response = await client.get("/school/people", headers=_biz(mint_token, graph.admin))
    assert response.status_code == 200, response.text
    _assert_graph(response.json(), graph, archived=False)


async def test_school_people_include_archived(
    client: AsyncClient, mint_token: MintTokenFn, graph: Graph
) -> None:
    response = await client.get(
        "/school/people", params={"includeArchived": "true"}, headers=_biz(mint_token, graph.admin)
    )
    assert response.status_code == 200, response.text
    _assert_graph(response.json(), graph, archived=True)


async def test_platform_people_matches_school_view(
    client: AsyncClient, mint_token: MintTokenFn, graph: Graph, session_factory: SessionFactory
) -> None:
    await _ensure_ops_user(session_factory)
    school = await client.get("/school/people", headers=_biz(mint_token, graph.admin))
    ops = await client.get(f"/platform/tenants/{graph.tenant.id}/people", headers=_ops(mint_token))
    assert ops.status_code == 200, ops.text
    assert ops.json() == school.json()
    _assert_graph(ops.json(), graph, archived=False)
    archived = await client.get(
        f"/platform/tenants/{graph.tenant.id}/people",
        params={"includeArchived": "true"},
        headers=_ops(mint_token),
    )
    _assert_graph(archived.json(), graph, archived=True)


async def test_platform_people_unknown_and_platform_tenant_are_404(
    client: AsyncClient, mint_token: MintTokenFn, session_factory: SessionFactory
) -> None:
    await _ensure_ops_user(session_factory)
    for tenant_id in (uuid4(), PLATFORM_TENANT_ID):
        response = await client.get(f"/platform/tenants/{tenant_id}/people", headers=_ops(mint_token))
        assert response.status_code == 404
        assert response.json()["code"] == "not_found"


async def test_platform_people_business_token_is_404(
    client: AsyncClient, mint_token: MintTokenFn, graph: Graph
) -> None:
    response = await client.get(
        f"/platform/tenants/{graph.tenant.id}/people", headers=_biz(mint_token, graph.admin)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_teacher_and_student_get_404_on_school_people(
    client: AsyncClient, mint_token: MintTokenFn, graph: Graph, seeded_student: SeededStudent
) -> None:
    for headers in (_biz(mint_token, graph.teacher), {"Authorization": f"Bearer {seeded_student.token}"}):
        response = await client.get("/school/people", headers=headers)
        assert response.status_code == 404
        assert response.json()["code"] == "not_found"


async def test_school_route_is_always_own_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    graph: Graph,
    seeded_teacher: SeededTeacher,
    session_factory: SessionFactory,
) -> None:
    admin2 = await _add_user(
        session_factory, seeded_teacher.other_tenant, "adm2", MembershipRole.SCHOOL_ADMIN
    )
    response = await client.get(
        "/school/people",
        headers={**_biz(mint_token, admin2), "X-Tenant-Id": str(graph.tenant.id)},
    )
    assert response.status_code in (200, 403, 404)
    if response.status_code == 200:
        body = response.json()
        assert [m["displayName"] for m in body["members"]] == ["名-adm2"]
        assert body["classes"] == []
        for text in ("示例教师", "七年级一班", "示例校管"):
            assert text not in response.text


async def test_people_query_count_is_fixed(
    client: AsyncClient,
    mint_token: MintTokenFn,
    graph: Graph,
    session_factory: SessionFactory,
    db_engine: AsyncEngine,
) -> None:
    statements: list[str] = []

    def _count(_conn: Any, _cursor: Any, statement: str, *_args: Any) -> None:
        statements.append(statement)

    async def measure() -> int:
        statements.clear()
        event.listen(db_engine.sync_engine, "before_cursor_execute", _count)
        try:
            response = await client.get(
                "/school/people", params={"includeArchived": "true"}, headers=_biz(mint_token, graph.admin)
            )
        finally:
            event.remove(db_engine.sync_engine, "before_cursor_execute", _count)
        assert response.status_code == 200, response.text
        return len(statements)

    before = await measure()
    # 数据规模翻倍：更多教师、班级、学生、任教关系。
    for i in range(6):
        teacher = await _add_user(session_factory, graph.tenant, f"extra-t{i}", MembershipRole.TEACHER)
        async with session_factory() as session:
            klass = TeachingClass(
                tenant_id=graph.tenant.id, name=f"新班{i}", grade="八年级", school_year="2026"
            )
            student = Student(tenant_id=graph.tenant.id, student_no=f"X{i:04d}", name=f"新生{i}")
            session.add_all([klass, student])
            await session.flush()
            session.add_all(
                [
                    ClassTeacher(
                        tenant_id=graph.tenant.id,
                        class_id=klass.id,
                        user_id=teacher.id,
                        role=ClassTeacherRole.LEAD,
                    ),
                    ClassStudent(tenant_id=graph.tenant.id, class_id=klass.id, student_id=student.id),
                ]
            )
            await session.commit()
    after = await measure()
    assert before == after
    people_selects = [s for s in statements if "teaching_classes" in s or "tenant_members" in s]
    assert people_selects  # 探针确实抓到了业务查询
