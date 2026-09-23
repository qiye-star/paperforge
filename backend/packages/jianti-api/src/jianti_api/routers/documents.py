"""``/documents``：原卷、页面、识题任务、审核（本阶段只落地详情查询 + 页面上传确认，

其余见 docs/rebuild/06 §五）。"""

from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import ContentKind, DocumentStatus
from jianti_adapters.db.models.ingestion import Document, Page
from jianti_adapters.db.repository import TenantRepository
from jianti_adapters.storage.validation import confirm_uploaded_image
from jianti_api.deps import get_session, require, storage
from jianti_api.files_acl import authorize_key
from jianti_api.routers.questions import QuestionOut
from jianti_api.schemas import CamelModel
from jianti_core.errors import (
    InvalidStorageKeyError,
    NotFoundError,
    NotImplementedYetError,
    PageContentLockedError,
)
from jianti_core.types import TenantContext
from jianti_domains.identity.policy import Action
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import DocumentKey, Purpose, parse_key

router = APIRouter(prefix="/documents", tags=["documents"])


class DocumentOut(CamelModel):
    id: UUID
    name: str
    mime_type: str
    status: DocumentStatus
    content_kind: ContentKind | None
    page_count: int
    subject: str | None
    grade: str | None
    source_year: int | None
    source_exam_type: str | None
    source_region: str | None
    source_textbook: str | None
    source_school: str | None
    error: str | None


class _DocumentRepository(TenantRepository[Document]):
    model = Document


@router.get("/{document_id}", response_model=DocumentOut, operation_id="getDocument", summary="原卷详情")
async def get_document(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DocumentOut:
    document = await _DocumentRepository(session, ctx.tenant_id).get(document_id)
    if document is None:
        raise NotFoundError()
    return DocumentOut.model_validate(document)


class ConfirmPageUploadRequest(CamelModel):
    #: 上传票据签发时服务端拼出的 key（见 jianti_api.routers.files.build_upload_key），
    #: 客户端原样带回来，不是自己构造的。
    key: str
    page_number: int = Field(ge=1)
    content_type: str
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    checksum: str | None = None


class ConfirmPageUploadResult(CamelModel):
    id: UUID
    page_number: int
    width: int
    height: int
    storage_key: str


@router.post(
    "/{document_id}/pages",
    response_model=ConfirmPageUploadResult,
    operation_id="confirmPageUpload",
    summary="确认页面图片上传——承载精确尺寸断言的参考实现，见 jianti_adapters.storage.validation",
)
async def confirm_page_upload(
    document_id: UUID,
    payload: ConfirmPageUploadRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.EXTRACTION_START))],
    session: Annotated[AsyncSession, Depends(get_session)],
    store: Annotated[StoragePort, Depends(storage)],
) -> ConfirmPageUploadResult:
    """06 只交付这一条参考确认路由——它正好承载"实际像素尺寸必须等于客户端声明的宽高"

    这条断言（``question_assets.bbox`` 是百分比，识题时乘回页面像素尺寸；声明尺寸撒谎
    会让整页的裁剪永久错位）。其余资源的确认端点（原卷、裁剪图、变式题图、答题卡照片）
    是资源特定的，留给各自的功能阶段照这个模式各写一条，不在这里长成万能端点。
    """
    parsed = parse_key(payload.key)
    if (
        not isinstance(parsed, DocumentKey)
        or parsed.purpose is not Purpose.PAGE
        or parsed.document_id != document_id
    ):
        raise InvalidStorageKeyError("key 与用途或所属文档不匹配")

    bucket = await authorize_key(session, ctx, parsed, write=True)

    existing = (
        await session.execute(
            select(Page).where(Page.document_id == document_id, Page.page_number == payload.page_number)
        )
    ).scalar_one_or_none()
    if existing is not None:
        # 移植旧系统 lib/page-record.ts 的 PageContentLockedError：该页已有识别结果，
        # 不能用不同图片覆盖；请新建试卷重新上传。
        raise PageContentLockedError()

    _stat, facts = await confirm_uploaded_image(
        store,
        payload.key,
        bucket=bucket,
        purpose=Purpose.PAGE,
        declared_content_type=payload.content_type,
        declared_width=payload.width,
        declared_height=payload.height,
    )

    page = Page(
        tenant_id=ctx.tenant_id,
        document_id=document_id,
        page_number=payload.page_number,
        storage_key=payload.key,
        width=facts.width,
        height=facts.height,
        checksum=payload.checksum,
    )
    session.add(page)
    await session.flush()
    return ConfirmPageUploadResult(
        id=page.id,
        page_number=page.page_number,
        width=page.width,
        height=page.height,
        storage_key=page.storage_key,
    )


class ReviewPageOut(CamelModel):
    id: UUID
    page_number: int
    image_url: str
    width: int
    height: int
    status: str


class DocumentReviewOut(CamelModel):
    document: DocumentOut
    pages: list[ReviewPageOut]
    questions: list[QuestionOut]


@router.get(
    "/{document_id}/review",
    response_model=DocumentReviewOut,
    operation_id="getDocumentReview",
    summary="原卷审核复合视图（契约占位，实现见 10；题图返回预签名 URL，不内联 base64）",
)
async def get_document_review(
    document_id: UUID,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
) -> DocumentReviewOut:
    raise NotImplementedYetError(stage="10")


class DeleteDocumentRequest(CamelModel):
    mode: Literal["with_questions", "source_only"]


class DeleteDocumentResult(CamelModel):
    deleted: bool
    mode: Literal["with_questions", "source_only"]
    questions_retained: bool
    file_delete_failures: int


@router.post(
    "/{document_id}/delete",
    response_model=DeleteDocumentResult,
    operation_id="deleteDocument",
    summary="删除原卷（契约占位，实现见 10；取代旧系统 DELETE /api/documents/{id} 携带 JSON body）",
)
async def delete_document(
    document_id: UUID,
    payload: DeleteDocumentRequest,
    ctx: Annotated[TenantContext, Depends(require(Action.QUESTION_APPROVE))],
) -> DeleteDocumentResult:
    raise NotImplementedYetError(stage="10")
