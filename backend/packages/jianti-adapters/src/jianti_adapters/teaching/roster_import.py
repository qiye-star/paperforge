"""名册导入的计划与落库（阶段 14 C2，docs/plan/14 R8/R9）。

``plan_roster`` 只读：把解析好的行对照数据库（学号 upsert、已在班、改名权限）算出每行会发生什么，
不写任何东西——``dryRun`` 与真实导入共用它。``apply_roster`` 在调用方的**同一个事务**里落库
（复用 ``ClassesRepository.add_student`` 的 upsert 语义）。

带账号模式（``mode=account``）：每个还没有关联账号的学生先在 Casdoor 建用户，成功后本地写
``users`` / ``tenant_members(student)`` / ``students.user_id``。Casdoor 不在本地事务里，所以**先调
Casdoor、成功了才写这一行**：Casdoor 失败的行整行不写（学生行与入班都不建），只报告 ``failed``，
其余行照常提交。反方向的窗口——Casdoor 已建成而本地事务最终回滚——留下无害的孤儿 Casdoor 账号；
同用户名再导入时会撞 ``casdoor_user_exists``，需要运营在 Casdoor 侧清理（已知缺口，见 report）。
初始密码只出现在返回值里，绝不落库、不写日志。
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.teaching.classes_repository import (
    RosterImportRepository,
    RosterOutcome,
    RosterSnapshotEntry,
)
from jianti_core.errors import CasdoorAdminError, CasdoorAdminUnavailableError
from jianti_domains.identity.accounts import placeholder_email
from jianti_domains.identity.invitations import generate_initial_password
from jianti_domains.identity.ports import CasdoorAdminPort
from jianti_domains.teaching.roster_csv import RosterRow

MayRename = Callable[[frozenset[UUID]], bool]

REASON_RENAME_NOT_ALLOWED = "rename_not_allowed"
REASON_ALREADY_LINKED = "already_linked"
REASON_CASDOOR_USER_EXISTS = "casdoor_user_exists"
REASON_CASDOOR_FAILED = "casdoor_failed"


class PlanAction(StrEnum):
    CREATE = "create"
    JOIN = "join"
    UPDATE = "update"
    UNCHANGED = "unchanged"


@dataclass(frozen=True, slots=True)
class PlannedRow:
    row: RosterRow
    action: PlanAction | None  # None = 有错误，不会写入
    entry: RosterSnapshotEntry | None
    error_reason: str | None = None

    @property
    def needs_account(self) -> bool:
        return self.action is not None and (self.entry is None or self.entry.student.user_id is None)


@dataclass(frozen=True, slots=True)
class RosterPlan:
    rows: list[PlannedRow]

    def count(self, *actions: PlanAction) -> int:
        return sum(1 for planned in self.rows if planned.action in actions)


async def plan_roster(
    repo: RosterImportRepository, *, class_id: UUID, rows: Sequence[RosterRow], may_rename: MayRename
) -> RosterPlan:
    snapshot = await repo.roster_snapshot(class_id=class_id, student_nos=[row.student_no for row in rows])
    planned: list[PlannedRow] = []
    for row in rows:
        entry = snapshot.get(row.student_no)
        if entry is None:
            planned.append(PlannedRow(row, PlanAction.CREATE, None))
            continue
        renamed = entry.student.name != row.name
        if renamed and not may_rename(entry.class_ids):
            planned.append(PlannedRow(row, None, entry, REASON_RENAME_NOT_ALLOWED))
        elif not entry.in_class:
            planned.append(PlannedRow(row, PlanAction.JOIN, entry))
        else:
            seat_changed = row.seat_number is not None and row.seat_number != entry.seat_number
            action = PlanAction.UPDATE if (renamed or seat_changed) else PlanAction.UNCHANGED
            planned.append(PlannedRow(row, action, entry))
    return RosterPlan(planned)


@dataclass(frozen=True, slots=True)
class CreatedAccount:
    student_no: str
    name: str
    username: str
    initial_password: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class RowNote:
    student_no: str
    reason: str


@dataclass(slots=True)
class RosterApplyResult:
    created: int = 0
    joined: int = 0
    updated: int = 0
    unchanged: int = 0
    accounts: list[CreatedAccount] = field(default_factory=list)
    skipped: list[RowNote] = field(default_factory=list)
    failed: list[RowNote] = field(default_factory=list)


def account_username(tenant_id: UUID, student_no: str) -> str:
    """``{租户短码}-{学号}``：短码取租户 id 十六进制前 8 位——同一 Casdoor 组织下跨租户学号可能撞名。"""
    return f"{tenant_id.hex[:8]}-{student_no}"


def _synthetic_email(username: str) -> str:
    return placeholder_email(username)


async def apply_roster(
    session: AsyncSession,
    repo: RosterImportRepository,
    casdoor_admin: CasdoorAdminPort | None,
    *,
    tenant_id: UUID,
    class_id: UUID,
    plan: RosterPlan,
    may_rename: MayRename,
    organization: str | None,
) -> RosterApplyResult:
    """``organization`` 非空 = 带账号模式（``casdoor_admin`` 此时必须非空，路由已先挡 503）。"""
    result = RosterApplyResult()
    for planned in plan.rows:
        if planned.action is None:
            continue
        row = planned.row
        create_account = organization is not None and planned.needs_account
        if organization is not None and not planned.needs_account:
            result.skipped.append(RowNote(row.student_no, REASON_ALREADY_LINKED))

        username = account_username(tenant_id, row.student_no)
        password: str | None = None
        casdoor_id: str | None = None
        if create_account:
            assert casdoor_admin is not None and organization is not None  # noqa: S101
            password = generate_initial_password()
            try:
                if await casdoor_admin.find_user_by_email(organization, _synthetic_email(username)):
                    result.failed.append(RowNote(row.student_no, REASON_CASDOOR_USER_EXISTS))
                    continue
                ref = await casdoor_admin.create_user(
                    organization=organization,
                    username=username,
                    display_name=row.name,
                    email=_synthetic_email(username),
                    password=password,
                )
            except (CasdoorAdminError, CasdoorAdminUnavailableError):
                result.failed.append(RowNote(row.student_no, REASON_CASDOOR_FAILED))
                continue
            casdoor_id = ref.casdoor_id

        student, outcome = await repo.import_student(
            class_id=class_id,
            student_no=row.student_no,
            name=row.name,
            seat_number=row.seat_number,
            may_rename=may_rename,
        )
        match outcome:
            case RosterOutcome.CREATED:
                result.created += 1
            case RosterOutcome.JOINED:
                result.joined += 1
            case RosterOutcome.UPDATED:
                result.updated += 1
            case RosterOutcome.UNCHANGED:
                result.unchanged += 1

        if create_account and casdoor_id is not None and password is not None:
            user = (
                await session.execute(select(User).where(User.casdoor_id == casdoor_id))
            ).scalar_one_or_none()
            if user is None:
                user = User(
                    casdoor_id=casdoor_id,
                    email=None,
                    display_name=row.name,
                    pool=UserPool.BIZ,
                    status=UserStatus.ACTIVE,
                )
                session.add(user)
                await session.flush()
            if await session.get(TenantMember, (tenant_id, user.id)) is None:
                session.add(
                    TenantMember(
                        tenant_id=tenant_id,
                        user_id=user.id,
                        role=MembershipRole.STUDENT,
                        status=MembershipStatus.ACTIVE,
                    )
                )
            student.user_id = user.id
            await session.flush()
            result.accounts.append(
                CreatedAccount(
                    student_no=row.student_no, name=row.name, username=username, initial_password=password
                )
            )
    return result
