"""跨领域共用的值对象。由需要它们的领域阶段按需填充，不要提前设计。"""

from dataclasses import dataclass
from enum import StrEnum
from typing import Final
from uuid import UUID

#: 平台租户的固定 id。docs/rebuild/04 决策 1：平台公共题库不是 tenant_id IS NULL，
#: 而是 tenants 表里 kind='platform' 的这一行——tenant_id 全表 NOT NULL 因此没有例外。
#: 这个字面量同时写死在 Alembic 迁移 0003_platform_tenant 里（迁移是冻结快照，不 import
#: 这个常量），两边靠 tests/unit/test_integrity.py::test_platform_tenant_id_matches_migration_literal
#: 保持同步，修改前先看那条测试。
PLATFORM_TENANT_ID: Final[UUID] = UUID("00000000-0000-0000-0000-000000000001")


class Role(StrEnum):
    """docs/rebuild/01 §1.1 的四个角色标识符。**放在 core 而不是 jianti_domains.identity 里，
    是因为 import-linter 的 domain-isolation 契约禁止六个领域互相 import**——
    teaching 将来要判断「仅任教班级」时也得认识 Role，它不能去 import identity。

    与 ``jianti_adapters.db.enums.MembershipRole`` 的关系：后者是 tenant_members.role 列的取值，
    只有三个，**没有 platform_admin**（运营用户不属于任何租户，没有成员行，见 users 表注释）。
    两者的关系 ``set(MembershipRole) | {"platform_admin"} == set(Role)`` 由
    tests/unit/test_role_enum_sync.py 锁死。
    """

    PLATFORM_ADMIN = "platform_admin"
    SCHOOL_ADMIN = "school_admin"
    TEACHER = "teacher"
    STUDENT = "student"


@dataclass(frozen=True, slots=True)
class TenantContext:
    """一次请求解析出来的租户上下文：谁、在哪个租户、什么角色。

    由 ``jianti_api.deps.current_tenant`` 产出，**其中 tenant_id 一定是校验过成员关系的**
    （前端传的 X-Tenant-Id 不是成员就 404），不是请求头的原样透传——旧系统
    ``lib/server.ts::requestOwner()`` 无条件信任请求头正是要消灭的那个毛病。
    """

    tenant_id: UUID
    role: Role
    user_id: UUID | None
    #: worker 没有登录用户，取 ``documents.created_by``，而该列是 ``ON DELETE SET NULL``；
    #: 下游 ``UsageRecordDraft.user_id`` 本来就可空，``jianti_api.deps.current_tenant``
    #: 永远给真值（对 API 请求），代价为零。
