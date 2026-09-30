"""``POST /classes/{classId}/roster/import``：CSV 导入学生名册（阶段 14 C2，docs/plan/14 R8/R9）。

租户域端点：``require(Action.STUDENT_ROSTER_IMPORT)``（教师 ◐ 仅任教班级，学校管理员 ●，学生 ○）+
``can_manage_class`` 资源级判断，不通过一律 404。multipart：``file``（≤2MB）、``mode=roster|account``、
``dryRun``。

- ``dryRun=true``：永远 200，返回 ``valid`` / 预览 / 全部行错误 / ``willCreate`` / ``willUpdate``，不写库、
  不碰 Casdoor。
- 真实导入：有任何行错误 → 422 ``roster_invalid``（``extra.errors`` 为全部行错误），什么都不写。
- ``mode=account``：为没有账号的学生在 Casdoor 建号并**一次性**返回初始密码（响应 ``Cache-Control:
  no-store``）；未配置 Casdoor 管理凭据 → 503，任何写入之前。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, Response, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.auth.casdoor_admin import UnconfiguredCasdoorAdmin
from jianti_adapters.teaching.classes_repository import RosterImportRepository
from jianti_adapters.teaching.roster_import import (
    PlanAction,
    PlannedRow,
    RosterApplyResult,
    RosterPlan,
    apply_roster,
    plan_roster,
)
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.audit import audit
from jianti_api.deps import get_casdoor_admin, get_session, require
from jianti_api.roster_import_schemas import (
    RosterAccountOut,
    RosterImportMode,
    RosterImportOut,
    RosterRowErrorOut,
    RosterRowNoteOut,
    RosterRowPreviewOut,
)
from jianti_core.config import settings
from jianti_core.errors import (
    CasdoorAdminUnavailableError,
    NotFoundError,
    PayloadTooLargeError,
    RosterInvalidError,
)
from jianti_core.types import TenantContext
from jianti_domains.audit import AuditAction
from jianti_domains.identity.policy import Action
from jianti_domains.identity.ports import CasdoorAdminPort
from jianti_domains.teaching.access import can_manage_class, can_manage_student
from jianti_domains.teaching.roster_csv import RosterParseResult, parse_roster_csv

router = APIRouter(prefix="/classes", tags=["classes"])

MAX_UPLOAD_BYTES = 2 * 1024 * 1024
PREVIEW_LIMIT = 50


def _errors(parsed: RosterParseResult, plan: RosterPlan) -> list[RosterRowErrorOut]:
    errors = [
        RosterRowErrorOut(line=e.line, field=e.field, code=e.code, message=e.message) for e in parsed.errors
    ]
    for planned in plan.rows:
        if planned.action is None:
            row = planned.row
            owner_name = planned.entry.student.name if planned.entry is not None else ""
            errors.append(
                RosterRowErrorOut(
                    line=row.line,
                    field="name",
                    code="rename_not_allowed",
                    message=(
                        f"第 {row.line} 行：学号“{row.student_no}”已属于学生“{owner_name}”"
                        "（其他班级也在使用），姓名不一致且你无权修改"
                    ),
                    reason=planned.error_reason,
                )
            )
    errors.sort(key=lambda e: e.line)
    return errors


def _preview(planned: PlannedRow) -> RosterRowPreviewOut:
    row = planned.row
    assert planned.action is not None  # noqa: S101
    return RosterRowPreviewOut(
        line=row.line,
        student_no=row.student_no,
        name=row.name,
        seat_number=row.seat_number,
        action=planned.action.value,
    )


@router.post(
    "/{class_id}/roster/import",
    response_model=RosterImportOut,
    status_code=200,
    operation_id="importClassRoster",
    summary="CSV 导入班级名册（dryRun 预检；account 模式同时建学生账号）",
)
async def import_class_roster(
    class_id: UUID,
    response: Response,
    ctx: Annotated[TenantContext, Depends(require(Action.STUDENT_ROSTER_IMPORT))],
    session: Annotated[AsyncSession, Depends(get_session)],
    casdoor_admin: Annotated[CasdoorAdminPort, Depends(get_casdoor_admin)],
    file: Annotated[UploadFile, File(description="名册 CSV（UTF-8 或 GBK），至多 2MB、2000 行")],
    mode: Annotated[RosterImportMode, Form()] = "roster",
    dry_run: Annotated[bool, Form(alias="dryRun")] = False,
) -> RosterImportOut:
    taught = await taught_class_ids(session, ctx)
    if not can_manage_class(ctx, taught_class_ids=taught, class_id=class_id):
        raise NotFoundError()
    repo = RosterImportRepository(session, ctx.tenant_id)
    if await repo.get(class_id) is None:
        raise NotFoundError()

    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise PayloadTooLargeError("名册文件超过 2MB 上限")

    if mode == "account" and isinstance(casdoor_admin, UnconfiguredCasdoorAdmin):
        raise CasdoorAdminUnavailableError()

    parsed = parse_roster_csv(data)

    def may_rename(student_class_ids: frozenset[UUID]) -> bool:
        return can_manage_student(ctx, taught_class_ids=taught, student_class_ids=student_class_ids)

    plan = await plan_roster(repo, class_id=class_id, rows=parsed.rows, may_rename=may_rename)
    errors = _errors(parsed, plan)
    valid = not errors

    out = RosterImportOut(
        class_id=class_id,
        mode=mode,
        dry_run=dry_run,
        valid=valid,
        will_create=plan.count(PlanAction.CREATE),
        will_update=plan.count(PlanAction.JOIN, PlanAction.UPDATE),
        unchanged=plan.count(PlanAction.UNCHANGED),
        will_create_accounts=(
            sum(1 for planned in plan.rows if planned.needs_account) if mode == "account" else 0
        ),
        rows=[_preview(p) for p in plan.rows if p.action is not None][:PREVIEW_LIMIT],
        errors=errors,
        accounts=[],
        skipped=[],
        failed=[],
        created_count=0,
        updated_count=0,
    )
    if dry_run:
        return out
    if not valid:
        raise RosterInvalidError(errors=[e.model_dump(by_alias=True) for e in errors])

    applied: RosterApplyResult = await apply_roster(
        session,
        repo,
        casdoor_admin,
        tenant_id=ctx.tenant_id,
        class_id=class_id,
        plan=plan,
        may_rename=may_rename,
        organization=settings.casdoor_org_biz if mode == "account" else None,
    )
    # 只记数量，绝不记密码 / 学号 / 姓名。
    await audit(
        session,
        ctx,
        tenant_id=ctx.tenant_id,
        action=AuditAction.ROSTER_IMPORT,
        target_type="class",
        target_id=class_id,
        detail={
            "mode": mode,
            "created": applied.created,
            "joined": applied.joined,
            "updated": applied.updated,
            "unchanged": applied.unchanged,
            "accountsCreated": len(applied.accounts),
            "skipped": len(applied.skipped),
            "failed": len(applied.failed),
        },
    )
    if applied.accounts:
        response.headers["Cache-Control"] = "no-store"
    out.accounts = [
        RosterAccountOut(
            student_no=a.student_no, name=a.name, username=a.username, initial_password=a.initial_password
        )
        for a in applied.accounts
    ]
    out.skipped = [RosterRowNoteOut(student_no=n.student_no, reason=n.reason) for n in applied.skipped]
    out.failed = [RosterRowNoteOut(student_no=n.student_no, reason=n.reason) for n in applied.failed]
    out.created_count = applied.created + applied.joined
    out.updated_count = applied.updated
    return out
