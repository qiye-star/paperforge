"""名册导入（``routers/roster_import.py``，阶段 14 C2）的出参模型。请求是 multipart，没有 JSON 请求体。"""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from jianti_api.schemas import CamelModel

RosterImportMode = Literal["roster", "account"]


class RosterRowErrorOut(CamelModel):
    line: int
    field: str
    code: str
    message: str
    #: 只有对照数据库才能发现的冲突（如 ``rename_not_allowed``）带上原因，纯 CSV 校验错误为 ``None``。
    reason: str | None = None


class RosterRowPreviewOut(CamelModel):
    line: int
    student_no: str
    name: str
    seat_number: str | None
    #: ``create`` 新建 / ``join`` 已有学生加入本班 / ``update`` 已在班且座号或姓名有变 / ``unchanged``。
    action: Literal["create", "join", "update", "unchanged"]


class RosterAccountOut(CamelModel):
    student_no: str
    name: str
    username: str
    #: 一次性初始密码：只在这一次响应里出现，服务端不存、不记日志。
    initial_password: str


class RosterRowNoteOut(CamelModel):
    student_no: str
    reason: str


class RosterImportOut(CamelModel):
    class_id: UUID
    mode: RosterImportMode
    dry_run: bool
    valid: bool
    will_create: int
    will_update: int
    unchanged: int
    #: 带账号模式下预计新建的账号数；名册模式恒为 0。
    will_create_accounts: int
    #: 预览（至多 50 行，仅无错误的行）。
    rows: list[RosterRowPreviewOut]
    errors: list[RosterRowErrorOut]
    #: 以下四项仅真实导入有值（dryRun 为空 / 0）。
    accounts: list[RosterAccountOut]
    skipped: list[RosterRowNoteOut]
    failed: list[RosterRowNoteOut]
    created_count: int
    updated_count: int
