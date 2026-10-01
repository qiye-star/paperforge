"""为单个学生开通登录账号（管理端「添加学生」时填了用户名）。

和 ``roster_import.apply_roster`` 的带账号模式是同一件事——**先调 Casdoor、成功了才写本地**——
只是对象是一名学生、用户名由管理员指定（而不是 ``租户短码-学号``）。Casdoor 不在本地事务里：
Casdoor 失败时调用方的异常会让本次请求的事务整体回滚（学生行也不会留下）；反方向（Casdoor 已建成、
本地事务最终回滚）只会留下一个无害的孤儿账号，同用户名再建时会撞 ``username_taken``。
初始密码只出现在返回值里，绝不落库、不写日志。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import MembershipRole, MembershipStatus, UserPool, UserStatus
from jianti_adapters.db.models.identity import TenantMember, User
from jianti_adapters.db.models.teaching import Student
from jianti_core.errors import StudentAlreadyHasAccountError, UsernameTakenError
from jianti_domains.identity.accounts import placeholder_email
from jianti_domains.identity.invitations import generate_initial_password
from jianti_domains.identity.ports import CasdoorAdminPort


@dataclass(frozen=True, slots=True)
class CreatedStudentAccount:
    username: str
    initial_password: str = field(repr=False)


async def create_student_account(
    session: AsyncSession,
    casdoor: CasdoorAdminPort,
    *,
    tenant_id: UUID,
    student: Student,
    username: str,
    organization: str,
) -> CreatedStudentAccount:
    if student.user_id is not None:
        raise StudentAlreadyHasAccountError()
    if await casdoor.find_user_by_username(organization, username) is not None:
        raise UsernameTakenError()

    password = generate_initial_password()
    ref = await casdoor.create_user(
        organization=organization,
        username=username,
        display_name=student.name,
        email=placeholder_email(username),
        password=password,
    )

    user = (await session.execute(select(User).where(User.casdoor_id == ref.casdoor_id))).scalar_one_or_none()
    if user is None:
        user = User(
            casdoor_id=ref.casdoor_id,
            email=None,
            display_name=student.name,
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
    return CreatedStudentAccount(username=username, initial_password=password)
