"""``/files``：预签名上传票据签发 + 预签名下载 URL 签发。docs/rebuild/06 §4。

**客户端永远不提供 key。** 服务端从类型化 id（``purpose``/``documentId``/``pageNumber``/
``sha256``/…）构造 key，上传路径因此完全没有穿越面——带 ``key`` 字段的请求在模型层就被
``extra="forbid"`` 拒绝，不需要运行时再判断一次。``parse_key`` 的穿越防护仍然存在并仍被
走到：下载路径（``GET /files/url?key=…``）和上传路径构造出 key 之后都会过一遍。

**下载端点用 query 参数，不用 ``{key:path}``**：key 含斜杠，放进路径会跟"key 本身以 `/url`
结尾"产生歧义，还会把 nginx 的路径规整化夹在攻击者和防护之间——验收 #7 就变成在测 nginx
而不是测这里的代码。

**批量读（``/documents/{id}/review``、``/papers/{id}/print-data``）不走这个端点**——那些
复合端点把预签名 URL 直接内联进各自的 response model，一次请求签好全部图，不做 N 次往返。
这个端点只服务"下载一个原卷 PDF"这类天然的一次性读。
"""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_api.deps import current_tenant, get_session, storage
from jianti_api.files_acl import authorize_key
from jianti_api.schemas import CamelModel
from jianti_core.errors import NotFoundError, PayloadTooLargeError, ValidationError
from jianti_core.types import Role, TenantContext
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import (
    LIMITS,
    Purpose,
    crop_key,
    generated_key,
    original_key,
    page_key,
    parse_key,
    submission_image_key,
    xobject_key,
)

router = APIRouter(prefix="/files", tags=["files"])

#: 只接受这几种内容类型——跟 jianti_adapters.storage.images.ALLOWED_FORMATS 加
#: application/pdf 对齐，key 的扩展名从这里派生（真正的格式校验发生在上传后的
#: confirm 步骤，通过 jianti_adapters.storage.images.inspect_image_header 嗅探）。
_EXTENSION_BY_CONTENT_TYPE: dict[str, str] = {
    "application/pdf": "pdf",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}


class UploadTicketRequest(CamelModel):
    model_config = ConfigDict(extra="forbid")

    purpose: Purpose
    content_type: str
    size: int = Field(gt=0)
    document_id: UUID | None = None
    submission_id: UUID | None = None
    question_id: UUID | None = None
    asset_id: UUID | None = None
    page_number: int | None = Field(None, ge=1)
    index: int | None = Field(None, ge=0)
    sha256: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")


class UploadTicket(CamelModel):
    key: str
    method: str
    url: str
    fields: dict[str, str]
    max_bytes: int


def _require[T](value: T | None, field_name: str) -> T:
    if value is None:
        raise ValidationError(f"{field_name} 是用途 {field_name!r} 必填的字段", missing_field=field_name)
    return value


def build_upload_key(payload: UploadTicketRequest) -> tuple[str, UUID]:
    """把类型化字段拼成一个 key。返回 ``(key, 归属 id)``——归属 id 目前只用来给调用方

    一个显式的、跟 ``purpose`` 无关的"这张票据是为哪个资源签的"值，真正的鉴权在
    ``jianti_api.files_acl.authorize_key`` 里，靠解析出的 ``StorageKey`` 自己带的归属信息。
    """
    limits = LIMITS[payload.purpose]
    if payload.content_type not in limits.content_types:
        raise ValidationError(
            "content_type 与用途不匹配", purpose=payload.purpose.value, content_type=payload.content_type
        )
    if payload.size > limits.max_bytes:
        raise PayloadTooLargeError()
    extension = _EXTENSION_BY_CONTENT_TYPE.get(payload.content_type)
    if extension is None:
        raise ValidationError("不支持的 content_type", content_type=payload.content_type)

    if payload.purpose is Purpose.ORIGINAL:
        document_id = _require(payload.document_id, "documentId")
        return original_key(document_id), document_id

    if payload.purpose is Purpose.PAGE:
        document_id = _require(payload.document_id, "documentId")
        page_number = _require(payload.page_number, "pageNumber")
        sha256 = _require(payload.sha256, "sha256")
        return page_key(document_id, page_number, sha256, extension), document_id

    if payload.purpose is Purpose.XOBJECT:
        document_id = _require(payload.document_id, "documentId")
        sha256 = _require(payload.sha256, "sha256")
        return xobject_key(document_id, sha256, extension), document_id

    if payload.purpose is Purpose.CROP:
        document_id = _require(payload.document_id, "documentId")
        question_id = _require(payload.question_id, "questionId")
        asset_id = _require(payload.asset_id, "assetId")
        return crop_key(document_id, question_id, asset_id), document_id

    if payload.purpose is Purpose.GENERATED:
        document_id = _require(payload.document_id, "documentId")
        question_id = _require(payload.question_id, "questionId")
        return generated_key(document_id, question_id), document_id

    submission_id = _require(payload.submission_id, "submissionId")
    question_id = _require(payload.question_id, "questionId")
    index = _require(payload.index, "index")
    return submission_image_key(submission_id, question_id, index, extension), submission_id


@router.post(
    "/upload-url",
    response_model=UploadTicket,
    operation_id="createUploadTicket",
    summary="签发上传票据（预签名 POST，不是 PUT——见 jianti_domains.ports.PresignedUpload）",
)
async def create_upload_ticket(
    payload: UploadTicketRequest,
    ctx: Annotated[TenantContext, Depends(current_tenant)],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> UploadTicket:
    """两道门：

    1. **角色门**（docs/plan/13 §4.1「上传票据（改）」）：学生只许申请 ``purpose=submission``（答题卡照片），
       非学生不许申请 ``purpose=submission``——照片只由学生本人上传。不满足一律 404（同全系统「无权与不存在
       同一响应」）。
    2. **对象门**：``jianti_api.files_acl.authorize_key``——文档属于本租户；提交是我自己的，且可写
       （作业进行中、未过截止时间、还没交卷，否则 409 ``assignment_closed``/``assignment_past_due``/
       ``resource_not_writable``）。
    """
    if (ctx.role is Role.STUDENT) != (payload.purpose is Purpose.SUBMISSION):
        raise NotFoundError()
    key, _owner_id = build_upload_key(payload)
    parsed = parse_key(key)  # 服务端拼出来的 key 仍然过一遍同一套穿越防护，不搞特殊通道
    bucket = await authorize_key(session, ctx, parsed, write=True)
    ticket = await store.presigned_upload(
        key,
        bucket=bucket,
        content_type=payload.content_type,
        max_bytes=LIMITS[payload.purpose].max_bytes,
        tenant_id=ctx.tenant_id,
    )
    return UploadTicket(
        key=ticket.key,
        method=ticket.method,
        url=ticket.url,
        fields=dict(ticket.fields),
        max_bytes=ticket.max_bytes,
    )


class DownloadUrlOut(CamelModel):
    url: str


@router.get(
    "/url",
    response_model=DownloadUrlOut,
    operation_id="createDownloadUrl",
    summary="签发下载用的预签名 URL",
)
async def create_download_url(
    key: Annotated[str, Query()],
    ctx: Annotated[TenantContext, Depends(current_tenant)],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
    download: Annotated[str | None, Query()] = None,
) -> DownloadUrlOut:
    parsed = parse_key(key)
    bucket = await authorize_key(session, ctx, parsed, write=False)
    url = await store.presigned_get(key, bucket=bucket, download_name=download)
    return DownloadUrlOut(url=url)
