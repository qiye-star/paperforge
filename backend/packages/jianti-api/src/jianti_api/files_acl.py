"""对象 key 的逐对象授权。

收窄自旧系统 ``app/api/files/[...key]/route.ts`` 的前缀授权（``documents/**`` 只查第 2 段
document id 就放行整个前缀，``crops/``/``pages/``/``generated/`` 之类的子路径从不单独校验）——
预签名 URL 天生是**单个对象**的授权，这里的谓词跟旧代码保持一致，只是作用范围收窄了：
文档归属当前租户才放行，写操作再多一条"资源状态允许写入"的检查。

跨租户/不存在的资源统一 404，不是 403——全系统规则（``docs/rebuild/01`` §2.3、
``jianti_core.errors.NotFoundError`` 的说明），旧系统的这个路由也已经是这么做的。
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import SubmissionStatus
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.db.models.teaching import Student, Submission
from jianti_core.errors import NotFoundError, ResourceNotWritableError
from jianti_core.types import Role, TenantContext
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import Bucket, DocumentKey, StorageKey, SubmissionKey, bucket_for, parse_key

#: 提交处于这两个状态时学生还能继续上传答题卡照片；批改完成（GRADED）之后不能再写。
_SUBMISSION_WRITABLE_STATUSES = frozenset({SubmissionStatus.ASSIGNED, SubmissionStatus.SUBMITTED})


async def authorize_key(
    session: AsyncSession, ctx: TenantContext, parsed: StorageKey, *, write: bool
) -> Bucket:
    """校验通过时返回该对象归属的桶（判定本身来自同一次归属行读取，不是拍脑袋的规则）；

    不通过时抛 ``NotFoundError``（跨租户/不存在）或 ``ResourceNotWritableError``
    （资源存在但当前状态不允许写入）。
    """
    if isinstance(parsed, DocumentKey):
        return await _authorize_document_key(session, ctx, parsed, write=write)
    return await _authorize_submission_key(session, ctx, parsed, write=write)


async def _authorize_document_key(
    session: AsyncSession, ctx: TenantContext, parsed: DocumentKey, *, write: bool
) -> Bucket:
    document = (
        await session.execute(
            select(Document).where(
                Document.id == parsed.document_id, Document.tenant_id == ctx.tenant_id
            )
        )
    ).scalar_one_or_none()
    if document is None:
        raise NotFoundError()
    if write and document.source_removed_at is not None:
        # 移植旧系统"原试卷来源已被删除，不能继续上传页面"的 409（旧系统 source_only 删除后
        # original_key 置空、source_removed_at 打时间戳，见 lib/document-bulk-actions.ts）。
        raise ResourceNotWritableError("原试卷来源已被移除，不能继续上传")
    return bucket_for(parsed, tenant_id=ctx.tenant_id)


async def _authorize_submission_key(
    session: AsyncSession, ctx: TenantContext, parsed: SubmissionKey, *, write: bool
) -> Bucket:
    row = (
        await session.execute(
            select(Submission.status, Student.user_id)
            .join(Student, Student.id == Submission.student_id)
            .where(Submission.id == parsed.submission_id, Submission.tenant_id == ctx.tenant_id)
        )
    ).first()
    if row is None:
        raise NotFoundError()
    status, student_user_id = row

    if ctx.role is Role.STUDENT and student_user_id != ctx.user_id:
        # 这是 deps.py 文档字符串里点名"留给各领域端点自己做"的资源级判断：粗粒度
        # require(action) 只挡到"学生能不能作答"，挡不到"这份提交是不是他自己的"。
        raise NotFoundError()
    if write and status not in _SUBMISSION_WRITABLE_STATUSES:
        raise ResourceNotWritableError("作业已批改，不能再修改作答")
    return bucket_for(parsed, tenant_id=ctx.tenant_id)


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

    1. **先逐 key ``authorize_key(write=False)``**（`dict.fromkeys` 保序去重，同一份文档的
       一堆 key 只会触发一次归属查询）。授权本身要查库。
    2. **再 ``asyncio.gather`` 把纯签名算完**——``presigned_get`` 是一次本地 SigV4 计算
       （没有网络往返、不碰 session），几十张图的画廊没必要串行等几十次调度点。

    这两段必须分开：把 ``authorize_key`` 挪进 gather 里的协程，就等于在**同一个
    ``AsyncSession`` 上并发执行语句**——SQLAlchemy 会直接抛 ``InvalidRequestError``
    （"concurrent operations are not permitted"），而不是给出某种可用的结果。签名阶段不做
    任何授权之外的检查，因此"调用方读不到的对象"在这之前就已经 404 了，不会被签出一条 URL。
    """
    unique_keys = [key for key in dict.fromkeys(keys) if key is not None]
    buckets: dict[str, Bucket] = {
        key: await authorize_key(session, ctx, parse_key(key), write=False) for key in unique_keys
    }
    signed = await asyncio.gather(
        *(store.presigned_get(key, bucket=buckets[key]) for key in unique_keys)
    )
    urls_by_key = dict(zip(unique_keys, signed, strict=True))
    return [None if key is None else urls_by_key[key] for key in keys]
