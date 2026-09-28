"""开发用示例数据播种：两个学校租户 + Casdoor 演示账号的本地镜像与成员关系。

**只在开发环境使用。** docs/rebuild/05「不做」清单明确把用户自助注册流程与邀请码留给了
14 阶段——这个命令不是那个功能的替代品，只是让开发机能走通 05 的验收清单，尤其是
「跨租户访问返回 404」那一条：需要两个租户，以及一个**只属于其中一个**的教师。

``deploy/casdoor/init_data.json`` 已经定义了四个演示账号（ops-admin / school-admin-demo /
teacher-demo / student-demo），但 Casdoor 是身份的唯一真相源（docs/rebuild/05 §5）——
这个脚本**不能**替 Casdoor 决定一个用户的 ``casdoor_id``。调用方必须先让每个演示账号真实
走过一次 OIDC 登录（或用 backend/scripts/dev_login.py 无头拿一次 token），从 token 的
``sub`` claim 里读出真实 casdoor_id，再传给这里。缺了某个 sub 就跳过对应用户，不报错——
允许每次只补齐手头已经登录过的那几个账号。

13 阶段（docs/plan/13 R19）追加两件事，供作业闭环的 localhost 验收：把 ``示例一中`` 的
``tenant_settings.teacher_mode`` 设为 ``school``（教师端「作业批改」「班级学生」两个导航只在学校模式下出现，
而 14 之前没有切换模式的写接口），并给 ``student-demo`` 建一条学生档案（``S0001``「演示学生」）并关联账号——
学生端的一切查询都经 ``students.user_id`` 解析「当前学生」，没有这条档案学生端就是空的。
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.sync import upsert_user_row
from jianti_adapters.db.enums import (
    MembershipRole,
    MembershipStatus,
    TeacherMode,
    TenantKind,
    TenantStatus,
    UserPool,
)
from jianti_adapters.db.models.billing import TenantSettings
from jianti_adapters.db.models.identity import Tenant, TenantMember, User
from jianti_adapters.db.models.teaching import Student

#: 与 deploy/casdoor/init_data.json 的两个 organization 隔离演示保持同名，仅供人类辨认。
TENANT_HOME_NAME = "示例一中"
#: 只用来证明跨租户 404——teacher-demo **不会**被挂到这个租户下。
TENANT_OTHER_NAME = "示例二中"
#: R19：``student-demo`` 的学生档案。学号是 ``(tenant_id, student_no)`` 唯一键，按它幂等。
DEMO_STUDENT_NO = "S0001"
DEMO_STUDENT_NAME = "演示学生"


@dataclass(frozen=True, slots=True)
class DemoRole:
    """四个演示账号的静态元数据（email/display_name 抄自 init_data.json，casdoor_id 运行时传入）。"""

    flag_name: str
    email: str
    display_name: str
    pool: UserPool
    #: None = 运营账号，不挂任何 tenant_members 行（见 users 表注释：运营用户不属于任何租户）；
    #: 其余三个角色都只挂到 ``TENANT_HOME_NAME``——``TENANT_OTHER_NAME`` 存在的唯一目的就是
    #: "这些账号不属于它"，用来验证跨租户 404。
    membership_role: MembershipRole | None


DEMO_ROLES: tuple[DemoRole, ...] = (
    DemoRole(
        flag_name="ops-admin",
        email="ops-admin@example.com",
        display_name="平台运营管理员",
        pool=UserPool.OPS,
        membership_role=None,
    ),
    DemoRole(
        flag_name="school-admin-demo",
        email="school-admin@example.com",
        display_name="示例学校管理员",
        pool=UserPool.BIZ,
        membership_role=MembershipRole.SCHOOL_ADMIN,
    ),
    DemoRole(
        flag_name="teacher-demo",
        email="teacher@example.com",
        display_name="示例教师",
        pool=UserPool.BIZ,
        membership_role=MembershipRole.TEACHER,
    ),
    DemoRole(
        flag_name="student-demo",
        email="student@example.com",
        display_name="示例学生",
        pool=UserPool.BIZ,
        membership_role=MembershipRole.STUDENT,
    ),
)


async def ensure_demo_tenants(session: AsyncSession) -> dict[str, Tenant]:
    """两个学校租户，按名字幂等：存在就复用，不存在才建。"""
    tenants: dict[str, Tenant] = {}
    for name in (TENANT_HOME_NAME, TENANT_OTHER_NAME):
        existing = (await session.execute(select(Tenant).where(Tenant.name == name))).scalar_one_or_none()
        if existing is None:
            existing = Tenant(name=name, kind=TenantKind.SCHOOL, status=TenantStatus.ACTIVE)
            session.add(existing)
            await session.flush()
        tenants[name] = existing
    return tenants


async def ensure_demo_account(
    session: AsyncSession, role: DemoRole, casdoor_id: str, home_tenant: Tenant
) -> User:
    """按角色 upsert 一行 ``users``，运营账号不挂成员关系，其余三个都只挂 ``home_tenant``。"""
    user = await upsert_user_row(
        session, casdoor_id=casdoor_id, email=role.email, display_name=role.display_name, pool=role.pool
    )
    if role.membership_role is not None:
        existing_membership = (
            await session.execute(
                select(TenantMember).where(
                    TenantMember.tenant_id == home_tenant.id, TenantMember.user_id == user.id
                )
            )
        ).scalar_one_or_none()
        if existing_membership is None:
            session.add(
                TenantMember(
                    tenant_id=home_tenant.id,
                    user_id=user.id,
                    role=role.membership_role,
                    status=MembershipStatus.ACTIVE,
                )
            )
            await session.flush()
    return user


async def ensure_school_mode(session: AsyncSession, tenant: Tenant) -> TenantSettings:
    """把租户切到学校模式（R19）。没有设置行就建一行（其余列取默认值），有就只改 ``teacher_mode``。"""
    row = (
        await session.execute(select(TenantSettings).where(TenantSettings.tenant_id == tenant.id))
    ).scalar_one_or_none()
    if row is None:
        row = TenantSettings(tenant_id=tenant.id, teacher_mode=TeacherMode.SCHOOL)
        session.add(row)
    else:
        row.teacher_mode = TeacherMode.SCHOOL
    await session.flush()
    return row


async def ensure_demo_student(session: AsyncSession, tenant: Tenant, user: User) -> Student:
    """``DEMO_STUDENT_NO`` 的学生档案并关联 ``user``（R19）。按学号幂等：已有这一行（比如教师先在花名册里
    手工建了）就只补关联、不改名字、不新建第二行。
    """
    student = (
        await session.execute(
            select(Student).where(Student.tenant_id == tenant.id, Student.student_no == DEMO_STUDENT_NO)
        )
    ).scalar_one_or_none()
    if student is None:
        student = Student(
            tenant_id=tenant.id, student_no=DEMO_STUDENT_NO, name=DEMO_STUDENT_NAME, user_id=user.id
        )
        session.add(student)
    else:
        student.user_id = user.id
    await session.flush()
    return student
