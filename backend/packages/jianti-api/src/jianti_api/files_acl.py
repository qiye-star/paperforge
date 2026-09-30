"""对象 key 的逐对象授权。

收窄自旧系统 ``app/api/files/[...key]/route.ts`` 的前缀授权（``documents/**`` 只查第 2 段
document id 就放行整个前缀，``crops/``/``pages/``/``generated/`` 之类的子路径从不单独校验）——
预签名 URL 天生是**单个对象**的授权，这里的谓词跟旧代码保持一致，只是作用范围收窄了：
文档归属当前租户才放行，写操作再多一条"资源状态允许写入"的检查。

**平台公共题库（docs/plan/14 A5，R5）**：平台租户的文档对象（在公开桶里）别的租户只能**读**，且只能读「平台里
对调用方可读的题」挂着的图——题 ``public``（``question_visible_condition`` 的平台一支），或已被调用方租户的试卷
条目 / 作业题引用（下架之后已进卷的题照常能打印）。原卷、页图、不可读的题的图一律 404，与跨租户同一个口径。
桶按文档**自己的**租户推（``bucket_for(..., tenant_id=文档的租户)``），不按调用方。同租户的文档对象：
教师只能读自己上传的文档里的对象，别的老师上传的文档只放行对其可见（或已被引用）的题的图（A5b，
``_authorize_teacher_reads``）；校管只放行本校 ``school`` 题或已被本租户试卷 / 作业引用的题的图，原卷与
页图 404（终审 I4，``_authorize_school_admin_reads``）。文档对象的**写**只给上传者本人（终审 C1，
``jianti_api.document_access.owned_document_conditions``）。

跨租户/不存在的资源统一 404，不是 403——全系统规则（``docs/rebuild/01`` §2.3、
``jianti_core.errors.NotFoundError`` 的说明），旧系统的这个路由也已经是这么做的。
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import ColumnElement, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.visibility import (
    question_visible_condition,
    readable_tenant_ids,
    referenced_by_tenant_condition,
)
from jianti_adapters.db.models.bank import MaterialAsset, Question, QuestionAsset
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.teaching import Assignment, Student, Submission, SubmissionAnswer
from jianti_adapters.teaching.students import taught_class_ids
from jianti_api.document_access import owned_document_conditions
from jianti_core.errors import InvalidStorageKeyError, NotFoundError, ResourceNotWritableError
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import (
    PRESIGN_GET_TTL_SECONDS,
    Bucket,
    DocumentKey,
    StorageKey,
    SubmissionKey,
    bucket_for,
    parse_key,
    submission_image_key,
)
from jianti_domains.teaching.access import can_grade_submission
from jianti_domains.teaching.submission_state import ensure_student_can_write


async def authorize_key(
    session: AsyncSession, ctx: TenantContext, parsed: StorageKey, *, write: bool
) -> Bucket:
    """校验通过时返回该对象归属的桶（判定本身来自同一次归属行读取，不是拍脑袋的规则）；

    不通过时抛 ``NotFoundError``（跨租户/不存在/无权）或 ``ResourceNotWritableError``
    （资源存在但当前状态不允许写入；答题卡照片的写还可能是 ``AssignmentClosedError``/
    ``AssignmentPastDueError``）。
    """
    if isinstance(parsed, DocumentKey):
        return await _authorize_document_key(session, ctx, parsed, write=write)
    return await _authorize_submission_key(session, ctx, parsed, write=write)


async def _authorize_document_key(
    session: AsyncSession, ctx: TenantContext, parsed: DocumentKey, *, write: bool
) -> Bucket:
    if ctx.role is Role.STUDENT:
        # R18：学生无权读写 ``documents/`` 前缀（原卷带答案、页图、题图、答案图）。学生看题图只走服务端
        # 按提交归属签好的 URL（``sign_snapshot_assets``）；作答视图的题图 URL 里带着 documentId，而原卷
        # key 是固定路径——这里不拦，学生就能在发布前拿 ``/files/url`` 签出整份带答案的原卷。
        raise NotFoundError()
    if not write:
        buckets = await _authorize_document_reads(
            session,
            tenant_id=ctx.tenant_id,
            parsed={"key": parsed},
            role=ctx.role,
            restrict_user=_restricted_user(ctx),
        )
        return buckets["key"]
    # 写：只有上传者本人能往文档里写（终审 C1 / I4，与文档端点同一个 ``owned_document_conditions``）。
    document = (
        await session.execute(
            select(Document).where(
                Document.id == parsed.document_id, *owned_document_conditions(ctx, uploader_only=True)
            )
        )
    ).scalar_one_or_none()
    if document is None:
        raise NotFoundError()
    if document.source_removed_at is not None:
        # 移植旧系统"原试卷来源已被删除，不能继续上传页面"的 409（旧系统 source_only 删除后
        # original_key 置空、source_removed_at 打时间戳，见 lib/document-bulk-actions.ts）。
        raise ResourceNotWritableError("原试卷来源已被移除，不能继续上传")
    return bucket_for(parsed, tenant_id=ctx.tenant_id)


async def _authorize_submission_key(
    session: AsyncSession, ctx: TenantContext, parsed: SubmissionKey, *, write: bool
) -> Bucket:
    """答题卡照片（docs/plan/13 R13/R21）：

    - **学生**：只能碰自己的提交；写（申请上传票据）还要求提交可写——作业关闭 409 ``assignment_closed``、
      过期 409 ``assignment_past_due``、已交卷 409 ``resource_not_writable``（``ensure_student_can_write``，
      与保存草稿 / 确认照片同一个判定、同一个顺序）。
    - **教师**：只能**读**自己任教（``class_teachers``）班级的提交；写一律 404（照片只由学生本人上传）。
    - 其余角色（学校管理员本阶段不开放答卷，R21）一律 404。
    """
    row = (
        await session.execute(
            select(
                Submission.status,
                Submission.class_id,
                Student.user_id,
                Assignment.status,
                Assignment.due_at,
            )
            .join(Student, Student.id == Submission.student_id)
            # 外连接：读路径只看提交与学生的归属，不因为作业行缺失（纯测试数据）就变成 404；
            # 写路径下面单独要求作业存在。
            .outerjoin(Assignment, Assignment.id == Submission.assignment_id)
            .where(Submission.id == parsed.submission_id, Submission.tenant_id == ctx.tenant_id)
        )
    ).first()
    if row is None:
        raise NotFoundError()
    status, class_id, student_user_id, assignment_status, due_at = row

    if ctx.role is Role.STUDENT:
        if student_user_id != ctx.user_id:
            # 这是 deps.py 文档字符串里点名"留给各领域端点自己做"的资源级判断：粗粒度
            # require(action) 只挡到"学生能不能作答"，挡不到"这份提交是不是他自己的"。
            raise NotFoundError()
        if write:
            if assignment_status is None:
                raise NotFoundError()
            ensure_student_can_write(
                status=status, assignment_status=assignment_status, due_at=_aware(due_at), now=now()
            )
            await _ensure_slot_free(session, parsed)
        return bucket_for(parsed, tenant_id=ctx.tenant_id)

    if write or not can_grade_submission(
        ctx, taught_class_ids=await taught_class_ids(session, ctx), class_id=class_id
    ):
        raise NotFoundError()
    return bucket_for(parsed, tenant_id=ctx.tenant_id)


def _aware(value: datetime | None) -> datetime | None:
    """PostgreSQL 返回带时区的时间；测试用的 SQLite 返回 naive 的（存的是 UTC）。"""
    return value if value is None or value.tzinfo is not None else value.replace(tzinfo=UTC)


async def _ensure_slot_free(session: AsyncSession, parsed: SubmissionKey) -> None:
    """已经挂在作答上的照片槽位不再签写票据（409 ``resource_not_writable``）：槽位 key 是固定的
    （``submissions/{sid}/{qid}/{n}``），重签一张就能在不经确认（像素 / 格式 / 尺寸校验）的情况下把已确认的
    照片悄悄换掉。要换图先删除再传。确认端点在「已挂上 → 幂等返回」之后才调这里，不受影响。
    """
    image_keys = (
        await session.execute(
            select(SubmissionAnswer.image_keys).where(
                SubmissionAnswer.submission_id == parsed.submission_id,
                SubmissionAnswer.question_id == parsed.question_id,
            )
        )
    ).scalar_one_or_none()
    key = submission_image_key(parsed.submission_id, parsed.question_id, parsed.index, parsed.extension)
    if image_keys and key in image_keys:
        raise ResourceNotWritableError("这张照片已经提交，请先删除再重新上传")


async def _authorize_document_reads(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    parsed: Mapping[str, DocumentKey],
    role: Role | None = None,
    restrict_user: UUID | None = None,
) -> dict[str, Bucket]:
    """一批 ``DocumentKey`` 的读授权（``authorize_key(write=False)`` 也走这里）：**一条**查询核对它们引用的
    文档
    都属于本租户或平台租户（任一不属于 → 404）；落在平台租户的再过 ``_authorize_platform_reads``（只放行对调
    用方
    可读的平台题挂着的图）。桶按文档自己的租户推。

    读路径只看文档归属（``source_removed_at`` 只拦写）；把「每个 key 一次 ``SELECT documents``」合成一次——
    题库一页 30 张卡片、几十张图，不该变成几十条归属查询（docs/rebuild/11 Task 7）。
    """
    document_ids = {key.document_id for key in parsed.values()}
    if not document_ids:
        return {}
    if role is Role.STUDENT:
        raise NotFoundError()  # 同 ``_authorize_document_key``：学生无权读 ``documents/`` 前缀（R18）
    owners: dict[UUID, UUID] = {
        document_id: owner
        for document_id, owner in (
            await session.execute(
                select(Document.id, Document.tenant_id).where(
                    Document.tenant_id.in_(readable_tenant_ids(tenant_id)), Document.id.in_(document_ids)
                )
            )
        ).all()
    }
    if set(owners) != document_ids:
        raise NotFoundError()
    foreign = {key: value for key, value in parsed.items() if owners[value.document_id] != tenant_id}
    if foreign:
        await _authorize_platform_reads(session, tenant_id=tenant_id, parsed=foreign)
    own_tenant = {key: value for key, value in parsed.items() if key not in foreign}
    if restrict_user is not None:
        await _authorize_teacher_reads(session, tenant_id=tenant_id, user_id=restrict_user, parsed=own_tenant)
    elif role is Role.SCHOOL_ADMIN and own_tenant:
        await _authorize_school_admin_reads(session, tenant_id=tenant_id, parsed=own_tenant)
    return {key: bucket_for(value, tenant_id=owners[value.document_id]) for key, value in parsed.items()}


def _restricted_user(ctx: TenantContext) -> UUID | None:
    """需要按「自己上传的文档 + 可见的题」收紧文档对象读取的调用方：教师（A5b）。校管另见
    ``_authorize_school_admin_reads``（终审 I4）；不带角色的内部调用（题库卡片 / 打印组装）不收紧。"""
    return ctx.user_id if ctx.role is Role.TEACHER else None


async def _authorize_teacher_reads(
    session: AsyncSession, *, tenant_id: UUID, user_id: UUID, parsed: Mapping[str, DocumentKey]
) -> None:
    """同租户文档对象对教师的读授权（A5b）：自己上传的文档里的对象照常放行；别的老师上传的文档，只放行

    「对调用方可见（自己创建 / 本校 ``school``）或已被本租户试卷 / 作业引用（R5）的题」
    挂着的图（题图与材料图）。
    别人的原卷、页图与私人题的图 → 404，与跨租户同一口径。
    """
    if not parsed:
        return
    document_ids = {value.document_id for value in parsed.values()}
    own = set(
        (
            await session.execute(
                select(Document.id).where(
                    Document.tenant_id == tenant_id,
                    Document.id.in_(document_ids),
                    Document.created_by == user_id,
                )
            )
        ).scalars()
    )
    others = {key: value for key, value in parsed.items() if value.document_id not in own}
    if others:
        await _authorize_question_reads(
            session,
            doc_tenant=tenant_id,
            condition=or_(
                question_visible_condition(tenant_id, user_id), referenced_by_tenant_condition(tenant_id)
            ),
            parsed=others,
        )


async def _authorize_school_admin_reads(
    session: AsyncSession, *, tenant_id: UUID, parsed: Mapping[str, DocumentKey]
) -> None:
    """本租户文档对象对校管的读授权（终审 I4，决策 E5）：只放行「本校 ``school`` 题，或已被本租户试卷 / 作业
    引用（R5）的题」挂着的图（题图与材料图）。

    教师的原卷、页图与私人题的图一律 404——校管管的是校本题库（下架端点），不是翻看每位老师的私人工作区。
    ``question_visible_condition(tenant_id, None)`` 不带用户时，本租户里能命中的只有 ``school`` 这一支。
    """
    await _authorize_question_reads(
        session,
        doc_tenant=tenant_id,
        condition=or_(question_visible_condition(tenant_id, None), referenced_by_tenant_condition(tenant_id)),
        parsed=parsed,
    )


async def _authorize_platform_reads(
    session: AsyncSession, *, tenant_id: UUID, parsed: Mapping[str, DocumentKey]
) -> None:
    """平台租户文档对象的读授权（R5）：每个 key 必须是「对 ``tenant_id`` 可读的平台题」的题图 / 材料图。

    可读 = ``public``（``question_visible_condition`` 不带用户时，能命中平台题的只有平台 ``public``
    这一支），或已被本租户的试卷条目 / 作业题引用（``referenced_by_tenant_condition``）。原卷、页图不挂在
    题上，自然 404。按解析后的 ``DocumentKey`` 比对（``authorize_key`` 只拿得到解析结果）。
    查询条数固定：可读题 1 + 题图 1 + 材料图 0~1。
    """
    await _authorize_question_reads(
        session,
        doc_tenant=PLATFORM_TENANT_ID,
        condition=or_(question_visible_condition(tenant_id, None), referenced_by_tenant_condition(tenant_id)),
        parsed=parsed,
    )


async def _authorize_question_reads(
    session: AsyncSession,
    *,
    doc_tenant: UUID,
    condition: ColumnElement[bool],
    parsed: Mapping[str, DocumentKey],
) -> None:
    """``parsed`` 的每个 key 必须是满足 ``condition`` 的题的题图 / 材料图，否则 404。"""
    document_ids = list({value.document_id for value in parsed.values()})
    readable = (
        await session.execute(
            select(Question.id, Question.material_id).where(
                Question.tenant_id == doc_tenant,
                Question.document_id.in_(document_ids),
                condition,
            )
        )
    ).all()
    question_ids = [question_id for question_id, _material_id in readable]
    material_ids = list({material_id for _question_id, material_id in readable if material_id is not None})
    stored: list[str] = []
    if question_ids:
        for crop, source in (
            await session.execute(
                select(QuestionAsset.crop_key, QuestionAsset.source_key).where(
                    QuestionAsset.tenant_id == doc_tenant, QuestionAsset.question_id.in_(question_ids)
                )
            )
        ).all():
            stored.extend(key for key in (crop, source) if key)
    if material_ids:
        stored.extend(
            (
                await session.execute(
                    select(MaterialAsset.storage_key).where(
                        MaterialAsset.tenant_id == doc_tenant,
                        MaterialAsset.material_id.in_(material_ids),
                    )
                )
            ).scalars()
        )
    allowed = {
        parsed_key for parsed_key in map(_parse_or_none, stored) if isinstance(parsed_key, DocumentKey)
    }
    if any(value not in allowed for value in parsed.values()):
        raise NotFoundError()


def _parse_or_none(key: str) -> StorageKey | None:
    try:
        return parse_key(key)
    except InvalidStorageKeyError:
        return None


async def _presign(
    store: StoragePort,
    keys: Sequence[str | None],
    buckets: Mapping[str, Bucket],
    *,
    expires: int = PRESIGN_GET_TTL_SECONDS,
) -> list[str | None]:
    unique_keys = list(buckets)
    signed = await asyncio.gather(
        *(store.presigned_get(key, bucket=buckets[key], expires=expires) for key in unique_keys)
    )
    urls_by_key = dict(zip(unique_keys, signed, strict=True))
    return [None if key is None else urls_by_key[key] for key in keys]


async def sign_download_urls(
    session: AsyncSession,
    ctx: TenantContext,
    store: StoragePort,
    keys: Sequence[str | None],
) -> list[str | None]:
    """逐 key 授权 + 批量现场签发下载 URL（``None`` 原样保留，位置一一对应）。

    这是 `authorize_key` 与预签名读这一对的原语，被 ``GET /files/url``、
    ``GET /questions/{id}/assets``（T4）与 ``GET /documents/{id}/review`` 共用——三处都要
    "同一个对象能不能读" 与 "签一条 URL" 这两件事，重复写第三遍只会让某个调用点忘了先授权。

    分两段，顺序不能颠倒：

    1. **先授权**（`dict.fromkeys` 保序去重）。文档对象的 key 合成一条归属查询
       （``_authorize_document_reads``，11 Task 7）；提交对象的 key 仍逐个 ``authorize_key``
       （要看学生身份与提交状态，数量也少）。授权本身要查库。
    2. **再 ``asyncio.gather`` 把纯签名算完**——``presigned_get`` 是一次本地 SigV4 计算
       （没有网络往返、不碰 session），几十张图的画廊没必要串行等几十次调度点。

    这两段必须分开：把 ``authorize_key`` 挪进 gather 里的协程，就等于在**同一个
    ``AsyncSession`` 上并发执行语句**——SQLAlchemy 会直接抛 ``InvalidRequestError``
    （"concurrent operations are not permitted"），而不是给出某种可用的结果。签名阶段不做
    任何授权之外的检查，因此"调用方读不到的对象"在这之前就已经 404 了，不会被签出一条 URL。
    """
    parsed = {key: parse_key(key) for key in dict.fromkeys(keys) if key is not None}
    buckets = await _authorize_document_reads(
        session,
        tenant_id=ctx.tenant_id,
        parsed={key: value for key, value in parsed.items() if isinstance(value, DocumentKey)},
        role=ctx.role,
        restrict_user=_restricted_user(ctx),
    )
    for key, value in parsed.items():
        if not isinstance(value, DocumentKey):
            buckets[key] = await authorize_key(session, ctx, value, write=False)
    return await _presign(store, keys, {key: buckets[key] for key in parsed})


async def sign_document_download_urls(
    session: AsyncSession,
    store: StoragePort,
    *,
    tenant_id: UUID,
    keys: Sequence[str | None],
    expires: int = PRESIGN_GET_TTL_SECONDS,
) -> list[str | None]:
    """只签**文档对象**（``documents/{id}/…``：页图、题图、材料图、合成题图）的 ``sign_download_urls``。

    给只拿得到 ``tenant_id``、没有完整 ``TenantContext`` 的组装函数用（``bank_schemas.build_bank_questions``
    ——变式采用在服务函数里调它；``paper_schemas.build_print_data`` 打印题图要 ``expires=
    PRINT_PRESIGN_TTL_SECONDS`` 600 秒，其余调用方原样用默认的 300 秒，不用改调用点）。文档对象的读授权
    与 ``sign_download_urls`` 走同一个 ``_authorize_document_reads``（本租户，或平台里可读的题的图）；混进来
    一个提交对象的 key
    （题目资产上不该出现，脏数据）一律 404。
    """
    parsed: dict[str, DocumentKey] = {}
    for key in dict.fromkeys(keys):
        if key is None:
            continue
        value = parse_key(key)
        if not isinstance(value, DocumentKey):
            raise NotFoundError()
        parsed[key] = value
    buckets = await _authorize_document_reads(session, tenant_id=tenant_id, parsed=parsed)
    return await _presign(store, keys, buckets, expires=expires)
