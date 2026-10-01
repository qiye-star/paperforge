"""阶段 14 收尾：管理端越权矩阵（docs/plan/14 末段「越权矩阵测试」）。

端点清单**动态**取自 FastAPI 路由表：全部 ``/platform*``、``/school*``，加上阶段 14 新增的
租户内端点（``/questions/visibility``、``/classes/{id}/roster/import``、``/paper-presets``）。
每个端点在 ``POLICY``（operationId → 允许的受众）里登记一行；``test_every_admin_route_has_a_policy_entry``
会在新增端点漏登记时**失败**，所以后续阶段的新端点绕不开这张矩阵。

断言口径：

- 没带令牌 → 401。
- 允许的受众 → 鉴权闸门不拦：不是 401/403，且**闸门没有抛 404**（``jianti_api.deps`` 里的 404 都记录下来）。
  请求体故意用 ``{}``/空——到 422 说明鉴权已过。带资源 id 的端点，处理器里「资源不存在」的 404
  与闸门 404 长得一样，所以靠上面的闸门探针区分，而不是靠状态码。
- 已登录但不被允许的受众 → 恰好 404（不许 403 泄露端点存在性）。唯一例外：运营令牌打租户内端点，
  运营账号没有 ``tenant_members`` 行，走的是 ``current_tenant`` 的 403「尚未加入任何空间」，
  这里断言 403/404 且不泄露任何租户数据（另有专门用例）。
- 跨租户：第二所学校的校管，用第一所学校的真实 id 请求 → 恰好 404（``CROSS_EXACT``，并有对照用例
  证明第一所学校自己的校管同一请求不是 404，避免断言空转）；无 id 的列表端点只断言响应里没有第一所学校的数据。
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from fastapi.routing import APIRoute
from httpx import AsyncClient, Response
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import jianti_api.deps as deps_module
from jianti_adapters.auth.casdoor_admin import FakeCasdoorAdmin
from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    QuestionVisibility,
    UserPool,
    UserStatus,
)
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_api.deps import get_casdoor_admin, health_redis
from jianti_api.main import app
from jianti_api.routers import ALL_ROUTERS
from jianti_core.errors import NotFoundError
from tests.api.conftest import (
    OPS_AUD,
    OPS_ORG,
    MintTokenFn,
    SeededQuestions,
    SeededStudent,
    SeededTeacher,
)

pytestmark = pytest.mark.usefixtures("patch_session_scope")

# ── 策略表 ────────────────────────────────────────────────────────────

OPS = "ops"
SCHOOL_ADMIN = "school_admin"
TEACHER = "teacher"
STUDENT = "student"

_OPS_ONLY = frozenset({OPS})
_SA_ONLY = frozenset({SCHOOL_ADMIN})
_SA_TEACHER = frozenset({SCHOOL_ADMIN, TEACHER})
_TEACHER_ONLY = frozenset({TEACHER})

#: operationId → 允许的受众。**新增 /platform、/school 端点必须在这里加一行**（见守卫用例）。
POLICY: dict[str, frozenset[str]] = {
    # ── /platform：仅运营池 ──
    "listPlatformModelProfiles": _OPS_ONLY,
    "createPlatformModelProfile": _OPS_ONLY,
    "updatePlatformModelProfile": _OPS_ONLY,
    "deletePlatformModelProfile": _OPS_ONLY,
    "testPlatformModelProfile": _OPS_ONLY,
    "repricePlatformModelProfileUsage": _OPS_ONLY,
    "setPlatformDefaultModelProfile": _OPS_ONLY,
    "listPlatformModelPresets": _OPS_ONLY,
    "discoverPlatformModels": _OPS_ONLY,
    "listTenantQuotas": _OPS_ONLY,
    "upsertTenantQuota": _OPS_ONLY,
    "deleteTenantQuota": _OPS_ONLY,
    "listPlatformQuotas": _OPS_ONLY,
    "getPlatformUsageSummary": _OPS_ONLY,
    "listPlatformAuditLogs": _OPS_ONLY,
    "listPlatformUsers": _OPS_ONLY,
    "disablePlatformUser": _OPS_ONLY,
    "enablePlatformUser": _OPS_ONLY,
    "resetPlatformUserPassword": _OPS_ONLY,
    "updatePlatformUser": _OPS_ONLY,
    "getPlatformHealth": _OPS_ONLY,
    "listPlatformTenants": _OPS_ONLY,
    "createPlatformTenant": _OPS_ONLY,
    "getPlatformTenant": _OPS_ONLY,
    "updatePlatformTenant": _OPS_ONLY,
    "disablePlatformTenant": _OPS_ONLY,
    "enablePlatformTenant": _OPS_ONLY,
    "softDeletePlatformTenant": _OPS_ONLY,
    "restorePlatformTenant": _OPS_ONLY,
    "listPlatformTagCatalog": _OPS_ONLY,
    "createPlatformTag": _OPS_ONLY,
    "updatePlatformTag": _OPS_ONLY,
    "deletePlatformTag": _OPS_ONLY,
    "listPlatformSchoolQuestions": _OPS_ONLY,
    "adoptPublicQuestions": _OPS_ONLY,
    "listPublicQuestions": _OPS_ONLY,
    "getPublicQuestion": _OPS_ONLY,
    "updatePublicQuestion": _OPS_ONLY,
    "takedownPublicQuestion": _OPS_ONLY,
    "republishPublicQuestion": _OPS_ONLY,
    "listPlatformPaperPresets": _OPS_ONLY,
    "createPlatformPaperPresetVersion": _OPS_ONLY,
    "updatePlatformPaperPresetDraft": _OPS_ONLY,
    "publishPlatformPaperPresetVersion": _OPS_ONLY,
    "retirePlatformPaperPresetVersion": _OPS_ONLY,
    # ── /school：仅学校管理员 ──
    "listSchoolAuditLogs": _SA_ONLY,
    "listSchoolMembers": _SA_ONLY,
    "createSchoolInvitation": _SA_ONLY,
    "listSchoolInvitations": _SA_ONLY,
    "revokeSchoolInvitation": _SA_ONLY,
    "disableSchoolMember": _SA_ONLY,
    "enableSchoolMember": _SA_ONLY,
    "resetSchoolMemberPassword": _SA_ONLY,
    "resetStudentPassword": _SA_TEACHER,
    "setStudentEmail": _SA_TEACHER,
    "replaceClassTeachers": _SA_ONLY,
    "listSchoolQuestions": _SA_ONLY,
    "takedownSchoolQuestions": _SA_ONLY,
    "getSchoolQuestion": _SA_ONLY,
    "listSchoolContributions": _SA_ONLY,
    "listSchoolAssignments": _SA_ONLY,
    "getSchoolReportOverview": _SA_ONLY,
    "getSchoolReportClasses": _SA_ONLY,
    "getSchoolReportMastery": _SA_ONLY,
    "getSchoolReportTeachers": _SA_ONLY,
    "listSchoolTagCatalog": _SA_ONLY,
    "createSchoolTag": _SA_ONLY,
    "updateSchoolTag": _SA_ONLY,
    "deleteSchoolTag": _SA_ONLY,
    # ── 阶段 14 新增的租户内端点 ──
    "setQuestionsVisibility": _SA_TEACHER,
    "importClassRoster": _SA_TEACHER,
    "listPaperPresets": _TEACHER_ONLY,
    # ── 阶段 14 R2：人员与班级关系图 ──
    "getPlatformTenantPeople": _OPS_ONLY,
    "getSchoolPeople": _SA_ONLY,
    "getPlatformSchoolQuestion": _OPS_ONLY,  # 阶段 14 R3
}

#: 不以 /platform、/school 开头、但属于阶段 14 越权面的端点（按 (method, path) 登记）。
_EXTRA_TENANT_ROUTES = {
    ("POST", "/questions/visibility"),
    ("POST", "/classes/{class_id}/roster/import"),
    ("GET", "/paper-presets"),
}

#: 「第二所学校的校管拿第一所学校的真实 id 请求必须 404」的端点：有真实 id、且能构造合法请求体。
CROSS_EXACT = frozenset(
    {
        "disableSchoolMember",
        "enableSchoolMember",
        "resetSchoolMemberPassword",
        "replaceClassTeachers",
        "importClassRoster",
        "getSchoolQuestion",
    }
)


@dataclass(frozen=True)
class Endpoint:
    op_id: str
    method: str
    path: str

    @property
    def id(self) -> str:
        return self.op_id


def _discover() -> list[Endpoint]:
    found: list[Endpoint] = []
    # ALL_ROUTERS 是 app 的唯一装配来源（main.py 循环 include）；新版 FastAPI 的 app.routes 是
    # ``_IncludedRouter`` 包装，不便遍历，直接读各 router 的路由（prefix 已并入 route.path）。
    routes = [route for router in ALL_ROUTERS for route in router.routes]
    for route in routes:
        if not isinstance(route, APIRoute):
            continue
        for method in sorted((route.methods or set()) - {"HEAD", "OPTIONS"}):
            in_scope = (
                route.path.startswith(("/platform", "/school"))
                or (
                    method,
                    route.path,
                )
                in _EXTRA_TENANT_ROUTES
            )
            if in_scope:
                found.append(
                    Endpoint(
                        route.operation_id or f"<no-operation-id {method} {route.path}>", method, route.path
                    )
                )
    return found


ENDPOINTS = _discover()

# ── 演员 ──────────────────────────────────────────────────────────────

ACTORS = ["none", "ops", "school_admin", "teacher", "student", "school_admin_2", "biz_nouser"]
_AUDIENCE = {
    "ops": OPS,
    "school_admin": SCHOOL_ADMIN,
    "school_admin_2": SCHOOL_ADMIN,
    "teacher": TEACHER,
    "student": STUDENT,
}


def _cases() -> list[Any]:
    cases = []
    for endpoint in ENDPOINTS:
        for actor in ACTORS:
            # 无用户行的业务池令牌只在 /platform 有意义（require_ops 不查用户就 404）；
            # 在租户内端点会先撞 current_user 的 401，那是另一条链路，不属于本矩阵。
            if actor == "biz_nouser" and not endpoint.path.startswith("/platform"):
                continue
            cases.append(pytest.param(endpoint, actor, id=f"{endpoint.id}-{actor}"))
    return cases


@dataclass
class World:
    tokens: dict[str, str]
    tenant_id: UUID
    class_id: UUID
    victim_id: UUID
    question_id: UUID
    #: 第一所学校的可识别字符串——第二所学校的响应里不许出现。
    markers: list[str]


@pytest.fixture(autouse=True)
def _fakes() -> Iterator[None]:
    class _Redis:
        async def ping(self) -> bool:
            return True

        async def get(self, name: str) -> str | None:
            return "1"

    app.dependency_overrides[get_casdoor_admin] = lambda: FakeCasdoorAdmin()
    app.dependency_overrides[health_redis] = lambda: _Redis()
    yield
    app.dependency_overrides.pop(get_casdoor_admin, None)
    app.dependency_overrides.pop(health_redis, None)


@pytest.fixture
def gate_404s(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """记录 ``jianti_api.deps`` 里抛出的每一个 404（``require``/``require_ops``/``current_tenant``）。

    处理器里的「资源不存在」用的是 ``jianti_core.errors.NotFoundError`` 本身，不会被记录——
    这样允许的受众打带资源 id 的端点时，能把「鉴权闸门拦了」与「资源真的不存在」分开。
    """
    hits: list[str] = []

    class GateNotFoundError(NotFoundError):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            hits.append("gate")
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(deps_module, "NotFoundError", GateNotFoundError)
    return hits


@pytest_asyncio.fixture(loop_scope="session")
async def world(
    session_factory: async_sessionmaker[AsyncSession],
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: User,
    seeded_second_teacher: User,
    seeded_student: SeededStudent,
    seeded_class: Any,
    seeded_questions: SeededQuestions,
) -> World:
    question = seeded_questions.questions[0]
    async with session_factory() as session:
        # 运营账号的本地镜像行：没有 tenant_members，用来验证「运营令牌打租户端点」不泄露。
        session.add(
            User(
                casdoor_id="u-ops-admin",
                email="ops@example.com",
                display_name="示例运营",
                pool=UserPool.OPS,
                status=UserStatus.ACTIVE,
            )
        )
        # 第二所学校（seeded_teacher.other_tenant）的校管。
        admin2 = User(
            casdoor_id="u-school-admin-2",
            email="admin2@example.com",
            display_name="二中校管",
            pool=UserPool.BIZ,
            status=UserStatus.ACTIVE,
        )
        session.add(admin2)
        await session.flush()
        session.add(
            TenantMember(
                tenant_id=seeded_teacher.other_tenant.id,
                user_id=admin2.id,
                role=MembershipRole.SCHOOL_ADMIN,
                status=MembershipStatus.ACTIVE,
            )
        )
        # 让 getSchoolQuestion 的对照用例有戏：这道题进校本库。
        await session.execute(
            update(Question).where(Question.id == question.id).values(visibility=QuestionVisibility.SCHOOL)
        )
        await session.commit()

    tokens = {
        "none": "",
        "ops": mint_token(sub="u-ops-admin", organization=OPS_ORG, audience=OPS_AUD),
        "school_admin": mint_token(sub=seeded_school_admin.casdoor_id),
        "teacher": mint_token(sub=seeded_teacher.user.casdoor_id),
        "student": seeded_student.token,
        "school_admin_2": mint_token(sub="u-school-admin-2"),
        "biz_nouser": mint_token(sub="u-biz-ghost"),
    }
    return World(
        tokens=tokens,
        tenant_id=seeded_teacher.home_tenant.id,
        class_id=seeded_class.id,
        victim_id=seeded_second_teacher.id,
        question_id=question.id,
        markers=[
            str(seeded_teacher.home_tenant.id),
            "示例一中",
            "teacher@example.com",
            "teacher2@example.com",
            "admin@example.com",
            "示例教师",
            "七年级一班",
            str(seeded_class.id),
            str(question.id),
            "题目 1",
        ],
    )


# ── 请求构造 ──────────────────────────────────────────────────────────

_FIXED_IDS = {name: uuid4() for name in ("profile_id", "invitation_id", "tag_id", "student_id")}


def _fill_path(endpoint: Endpoint, w: World) -> str:
    values: dict[str, Any] = {
        "tenant_id": w.tenant_id,
        "user_id": w.victim_id,
        "class_id": w.class_id,
        "question_id": w.question_id,
        "period": "month",
        "key": "zhongkao_math",
        "version": 1,
    }
    values.update(_FIXED_IDS)
    return re.sub(r"\{(\w+)\}", lambda m: str(values[m.group(1)]), endpoint.path)


def _request(endpoint: Endpoint, actor: str, w: World) -> tuple[str, str, dict[str, str], dict[str, Any]]:
    headers = {"Authorization": f"Bearer {w.tokens[actor]}"} if actor != "none" else {}
    kwargs: dict[str, Any] = {}
    if endpoint.op_id == "importClassRoster":
        kwargs["data"] = {"mode": "roster", "dryRun": "true"}
        kwargs["files"] = {"file": ("roster.csv", "学号,姓名\nS9001,新生\n".encode(), "text/csv")}
    elif endpoint.op_id == "replaceClassTeachers":
        kwargs["json"] = {"teachers": [{"userId": str(w.victim_id), "role": "lead"}]}
    elif endpoint.method in ("POST", "PUT", "PATCH"):
        kwargs["json"] = {}
    return endpoint.method, _fill_path(endpoint, w), headers, kwargs


def _code(response: Response) -> str | None:
    try:
        body = response.json()
    except ValueError:
        return None
    return body.get("code") if isinstance(body, dict) else None


# ── 守卫 ──────────────────────────────────────────────────────────────


def test_every_admin_route_has_a_policy_entry() -> None:
    """新增 /platform、/school 端点（或上面登记的租户内端点）而没在 POLICY 里写一行 → 这里失败。"""
    assert ENDPOINTS, "路由表里没有找到任何管理端点，探测逻辑坏了"
    missing = sorted(f"{e.method} {e.path} ({e.op_id})" for e in ENDPOINTS if e.op_id not in POLICY)
    assert not missing, (
        "这些管理端点没有越权策略（在 tests/api/test_admin_authz_matrix.py::POLICY 登记）：\n"
        + "\n".join(missing)
    )


def test_policy_has_no_stale_entries() -> None:
    known = {e.op_id for e in ENDPOINTS}
    stale = sorted(set(POLICY) - known)
    assert not stale, f"POLICY 里有已不存在的端点：{stale}"


def test_admin_route_scope_is_covered() -> None:
    """三条显式登记的租户内端点确实存在（改名/移动路径时提醒同步更新登记）。"""
    present = {(e.method, e.path) for e in ENDPOINTS}
    assert _EXTRA_TENANT_ROUTES <= present, _EXTRA_TENANT_ROUTES - present


# ── 矩阵 ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("endpoint", "actor"), _cases())
async def test_authz_matrix(
    endpoint: Endpoint, actor: str, client: AsyncClient, world: World, gate_404s: list[str]
) -> None:
    allowed_audiences = POLICY[endpoint.op_id]
    method, path, headers, kwargs = _request(endpoint, actor, world)
    response = await client.request(method, path, headers=headers, **kwargs)
    status = response.status_code
    label = f"{actor} {method} {endpoint.path} -> {status} {response.text[:200]}"

    if actor == "none":
        assert status == 401, label
        return

    if actor == "biz_nouser":
        # 业务池令牌打 /platform：闸门在查用户之前就 404。
        assert status == 404, label
        assert _code(response) == "not_found", label
        return

    audience = _AUDIENCE[actor]
    if audience in allowed_audiences:
        if actor == "school_admin_2" and endpoint.op_id in CROSS_EXACT:
            assert status == 404, label
            assert _code(response) == "not_found", label
            return
        assert status not in (401, 403), label
        assert not gate_404s, f"鉴权闸门误拦了允许的受众：{label}"
        assert status < 500, label
        if actor == "school_admin_2" and 200 <= status < 300:
            for marker in world.markers:
                assert marker not in response.text, f"第二所学校看到了第一所学校的数据 {marker!r}：{label}"
        return

    if actor == "ops":
        # 运营账号没有租户成员关系：current_tenant 的 403「尚未加入任何空间」（或 404），不泄露数据。
        assert status in (403, 404), label
        assert _code(response) in ("forbidden", "not_found"), label
        return

    assert status == 404, f"越权应恰好 404，不许 403 泄露：{label}"
    assert _code(response) == "not_found", label


@pytest.mark.parametrize("op_id", sorted(CROSS_EXACT))
async def test_cross_tenant_controls_are_not_vacuous(
    op_id: str, client: AsyncClient, world: World, gate_404s: list[str]
) -> None:
    """对照：第一所学校自己的校管发同一个请求**不是** 404——否则上面「跨租户恰好 404」是空断言。"""
    endpoint = next(e for e in ENDPOINTS if e.op_id == op_id)
    method, path, headers, kwargs = _request(endpoint, "school_admin", world)
    response = await client.request(method, path, headers=headers, **kwargs)
    assert response.status_code not in (401, 403, 404), (
        f"{op_id}: {response.status_code} {response.text[:200]}"
    )
    assert not gate_404s


# ── 运营令牌打租户内端点：不泄露 ───────────────────────────────────────

_TENANT_DATA_PATHS = [
    "/classes",
    "/bank/overview",
    "/questions",
    "/documents",
    "/paper-library",
    "/assignments",
    "/models",
    "/usage/summary",
    "/tenant/settings",
    "/student/assignments",
    "/school/members",
    "/school/reports/overview",
    "/school/questions",
    "/paper-presets",
]


@pytest.mark.parametrize("with_tenant_header", [False, True], ids=["no-header", "x-tenant-id"])
@pytest.mark.parametrize("path", _TENANT_DATA_PATHS)
async def test_ops_token_on_tenant_endpoints_is_rejected_without_leaking(
    path: str, with_tenant_header: bool, client: AsyncClient, world: World
) -> None:
    headers = {"Authorization": f"Bearer {world.tokens['ops']}"}
    if with_tenant_header:
        headers["X-Tenant-Id"] = str(world.tenant_id)
    response = await client.get(path, headers=headers)
    assert 400 <= response.status_code < 500, f"{path} -> {response.status_code} {response.text[:200]}"
    assert response.status_code in (403, 404), f"{path} -> {response.status_code}"
    assert _code(response) in ("forbidden", "not_found")
    for marker in world.markers:
        assert marker not in response.text, f"{path} 泄露了租户数据 {marker!r}"
    assert "items" not in response.text
