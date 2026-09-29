"""``/comment-templates`` 四个端点的数据库读写（13 追加需求「评语模板」）。

规则（规范化、每类 50 条上限、内置预设去重）在 ``jianti_domains.teaching.comment_templates``；这里只做
「本人 + 本租户」范围内的读写：别人的模板、别的租户的模板一律当作不存在（404）。
写法照 ``jianti_adapters.papers.template_repository.PaperTemplateRepository``：写前查一次重名，
``flush`` 的 ``IntegrityError`` 兜底翻成同一个 ``DuplicateNameError``（真实并发竞态）。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import ColumnElement, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.teaching import CommentTemplate
from jianti_core.errors import DuplicateNameError, NotFoundError
from jianti_domains.enums import CommentTemplateKind
from jianti_domains.teaching.comment_templates import ensure_can_add, normalize_template_text

_DUPLICATE_MESSAGE = "已有相同文字的评语模板"


class CommentTemplateRepository:
    def __init__(self, session: AsyncSession, tenant_id: UUID, owner_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id
        self._owner_id = owner_id

    def _mine(self) -> tuple[ColumnElement[bool], ...]:
        return (CommentTemplate.tenant_id == self._tenant_id, CommentTemplate.owner_id == self._owner_id)

    async def list(self, kind: CommentTemplateKind) -> list[CommentTemplate]:
        stmt = (
            select(CommentTemplate)
            .where(*self._mine(), CommentTemplate.kind == kind)
            .order_by(CommentTemplate.position, CommentTemplate.created_at, CommentTemplate.id)
        )
        return list((await self._session.execute(stmt)).scalars().all())

    async def get_or_404(self, template_id: UUID) -> CommentTemplate:
        row = (
            await self._session.execute(
                select(CommentTemplate).where(*self._mine(), CommentTemplate.id == template_id)
            )
        ).scalar_one_or_none()
        if row is None:
            raise NotFoundError()
        return row

    async def _ensure_text_available(
        self, kind: CommentTemplateKind, text: str, *, exclude_id: UUID | None = None
    ) -> None:
        stmt = select(CommentTemplate.id).where(
            *self._mine(), CommentTemplate.kind == kind, CommentTemplate.text == text
        )
        if exclude_id is not None:
            stmt = stmt.where(CommentTemplate.id != exclude_id)
        if (await self._session.execute(stmt.limit(1))).first() is not None:
            raise DuplicateNameError(_DUPLICATE_MESSAGE)

    async def _flush(self) -> None:
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise DuplicateNameError(_DUPLICATE_MESSAGE) from exc

    async def create(self, kind: CommentTemplateKind, raw_text: str) -> CommentTemplate:
        """顺序：规范化（422）→ 重名（409）→ 上限（422）→ 取末尾位置落库。"""
        text = normalize_template_text(raw_text)
        await self._ensure_text_available(kind, text)
        count, max_position = (
            await self._session.execute(
                select(func.count(), func.max(CommentTemplate.position)).where(
                    *self._mine(), CommentTemplate.kind == kind
                )
            )
        ).one()
        ensure_can_add(int(count))
        row = CommentTemplate(
            tenant_id=self._tenant_id,
            owner_id=self._owner_id,
            kind=kind,
            text=text,
            position=0 if max_position is None else int(max_position) + 1,
        )
        self._session.add(row)
        await self._flush()
        return row

    async def update_text(self, template_id: UUID, raw_text: str) -> CommentTemplate:
        row = await self.get_or_404(template_id)
        text = normalize_template_text(raw_text)
        if text != row.text:
            await self._ensure_text_available(row.kind, text, exclude_id=row.id)
            row.text = text
            await self._flush()
        return row

    async def delete(self, template_id: UUID) -> None:
        row = await self.get_or_404(template_id)
        await self._session.delete(row)
        await self._session.flush()
