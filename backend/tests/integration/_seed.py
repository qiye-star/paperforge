"""集成测试的数据构造工厂。~60 个集成测试大多需要一个租户 + 文档才能起步，

这里把默认值全部填合法，只暴露测试真正关心的覆盖参数——这是这类测试套件
最容易腐烂的地方（见 docs/rebuild/04 §5 的实施计划）。
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from jianti_adapters.db.models import (
    Document,
    DocumentJob,
    DocumentSection,
    ExtractionRun,
    Page,
    Question,
    Tenant,
    TenantMember,
    TenantSettings,
    User,
)
from jianti_adapters.db.models.bank import QuestionAsset
from jianti_adapters.db.models.papers import Paper, PaperFolder, PaperItem
from jianti_core.time import now

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


@dataclass
class SeedFactory:
    """挂在一个 AsyncSession 上；每个方法 flush 但不 commit——commit/rollback

    交给调用方的事务边界（见 conftest.py 的 db_session fixture）。
    """

    session: AsyncSession

    async def tenant(self, **overrides: Any) -> Tenant:
        defaults: dict[str, Any] = {"name": "测试租户", "kind": "personal", "status": "active"}
        defaults.update(overrides)
        obj = Tenant(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def document(self, tenant_id: UUID, **overrides: Any) -> Document:
        defaults: dict[str, Any] = {
            "tenant_id": tenant_id,
            "name": "测试文档",
            "mime_type": "application/pdf",
            "status": "reviewing",
            "page_count": 1,
        }
        defaults.update(overrides)
        obj = Document(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def section(self, document: Document, *, ordinal: int = 0, **overrides: Any) -> DocumentSection:
        defaults: dict[str, Any] = {
            "tenant_id": document.tenant_id,
            "document_id": document.id,
            "ordinal": ordinal,
            "label": "default",
            "is_question_section": True,
        }
        defaults.update(overrides)
        obj = DocumentSection(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def page(self, document: Document, page_number: int, **overrides: Any) -> Page:
        defaults: dict[str, Any] = {
            "tenant_id": document.tenant_id,
            "document_id": document.id,
            "page_number": page_number,
            "storage_key": f"documents/{document.id}/pages/{page_number:04d}.jpg",
            "width": 1000,
            "height": 1400,
            "status": "ready",
        }
        defaults.update(overrides)
        obj = Page(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def extraction_run(self, document: Document, page_number: int, **overrides: Any) -> ExtractionRun:
        defaults: dict[str, Any] = {
            "tenant_id": document.tenant_id,
            "document_id": document.id,
            "page_number": page_number,
            "provider": "anthropic-messages",
            "model": "claude",
            "status": "complete",
        }
        defaults.update(overrides)
        obj = ExtractionRun(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def document_job(self, document: Document | None = None, **overrides: Any) -> DocumentJob:
        """T10 租约测试专用：默认自建一份租户 + 文档，测试只需要关心

        status/lease_owner/lease_expires_at/attempt 这些租约字段本身。传入已有
        ``document`` 可以把任务挂到某个特定租户/文档上（例如同一租户下测试容量）。
        """
        if document is None:
            tenant = await self.tenant()
            document = await self.document(tenant.id)
        defaults: dict[str, Any] = {
            "document_id": document.id,
            "tenant_id": document.tenant_id,
            "status": "queued",
            "attempt": 0,
        }
        defaults.update(overrides)
        obj = DocumentJob(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def tenant_settings(self, tenant: Tenant, **overrides: Any) -> TenantSettings:
        defaults: dict[str, Any] = {"tenant_id": tenant.id}
        defaults.update(overrides)
        obj = TenantSettings(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def question(
        self, document: Document, section: DocumentSection, number: str, **overrides: Any
    ) -> Question:
        defaults: dict[str, Any] = {
            "tenant_id": document.tenant_id,
            "document_id": document.id,
            "section_id": section.id,
            "number": number,
            "type": "single",
            "stem": f"第 {number} 题",
            "answer": "A",
            "analysis": "",
            "answer_status": "present",
            "page_number": 1,
            "bbox": {"x": 0, "y": 0, "width": 10, "height": 10},
            "status": "pending",
            "confidence": 0.9,
            "score": 5,
            "visibility": "private",
        }
        defaults.update(overrides)
        obj = Question(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def question_asset(self, question: Question, **overrides: Any) -> QuestionAsset:
        defaults: dict[str, Any] = {
            "tenant_id": question.tenant_id,
            "question_id": question.id,
            "kind": "figure",
            "role": "question",
            "bbox": {"x": 0, "y": 0, "width": 10, "height": 10},
        }
        defaults.update(overrides)
        obj = QuestionAsset(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def paper(
        self,
        tenant: Tenant,
        *,
        title: str = "卷",
        settings: dict[str, Any] | None = None,
        folder: PaperFolder | None = None,
        **overrides: Any,
    ) -> Paper:
        defaults: dict[str, Any] = {
            "tenant_id": tenant.id,
            "title": title,
            "settings": settings if settings is not None else {},
            "folder_id": folder.id if folder is not None else None,
        }
        defaults.update(overrides)
        obj = Paper(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def paper_item(
        self,
        paper: Paper,
        question: Question,
        *,
        position: int,
        section_id: str = "objective",
        score: Decimal = Decimal(5),
        **overrides: Any,
    ) -> PaperItem:
        defaults: dict[str, Any] = {
            "tenant_id": paper.tenant_id,
            "paper_id": paper.id,
            "question_id": question.id,
            "position": position,
            "section_id": section_id,
            "score": score,
        }
        defaults.update(overrides)
        obj = PaperItem(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def user(self, **overrides: Any) -> User:
        defaults: dict[str, Any] = {
            "casdoor_id": f"u-{uuid4().hex[:12]}",
            "email": "seed-user@example.com",
            "display_name": "测试用户",
            "pool": "biz",
            "status": "active",
        }
        defaults.update(overrides)
        obj = User(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def tenant_member(self, tenant: Tenant, user: User, **overrides: Any) -> TenantMember:
        defaults: dict[str, Any] = {
            "tenant_id": tenant.id,
            "user_id": user.id,
            "role": "teacher",
            "status": "active",
        }
        defaults.update(overrides)
        obj = TenantMember(**defaults)
        self.session.add(obj)
        await self.session.flush()
        return obj

    async def bundle(self) -> Bundle:
        """最常见的组合：一个租户 + 一份单节文档 + 一页。"""
        tenant = await self.tenant()
        document = await self.document(tenant.id)
        section = await self.section(document)
        page = await self.page(document, 1)
        return Bundle(tenant=tenant, document=document, section=section, page=page)


@dataclass
class Bundle:
    tenant: Tenant
    document: Document
    section: DocumentSection
    page: Page


def new_uuid() -> UUID:
    return uuid4()


__all__ = ["Bundle", "SeedFactory", "new_uuid", "now"]
