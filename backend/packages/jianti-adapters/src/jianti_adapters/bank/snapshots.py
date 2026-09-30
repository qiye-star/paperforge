"""变式原题快照的读取（docs/rebuild/11 §3，Task 7；Task 9 的检查点 ①② 与 Task 10 的检查点 ③ 共用）。

一次读出生成 / 采用前置校验要的全部东西：原题、所属文档、学科、「在题库里」、内容哈希的输入
（``SourceSnapshot``）、材料正文（R10：进提示词、不进哈希）与要喂给模型的图（R9）。

两条排序规则都在这里定死（R12）：

- 标签名按 Unicode 码点排（``sorted_tag_names``），**不靠** ``ORDER BY``——PostgreSQL 库的
  排序规则可能是 ``zh_CN``；
- 哈希用的资产 key 取这道题**全部** ``question_assets``（任何 role），
  ``ORDER BY position, created_at, id``。

**每次都从数据库重读**（``populate_existing``）：应用的 session 是 ``expire_on_commit=False``，
同一个 session 里先前取过的原题 / 文档留在 identity map 里，普通 ``SELECT`` 返回的是那份旧对象、
不会用库里的新值覆盖它——检查点 ②③ 要比较的恰恰是「生成期间别的请求改过没有」，读到旧对象就等于没查。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.visibility import question_visible_condition
from jianti_adapters.db.enums import AssetRole, DocumentStatus, QuestionStatus
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_domains.bank.variation_hash import SourceSnapshot, asset_hash_key, sorted_tag_names

#: 喂给模型的题图角色（R9）：题面图与选项图；``answer`` 的图不喂。
_PROMPT_IMAGE_ROLES = frozenset({AssetRole.QUESTION, AssetRole.OPTION})


@dataclass(frozen=True, slots=True)
class ImageRef:
    """一张要喂给命题 / 审校模型的图（R9）：原题的题面图 / 选项图，或所属材料的图。

    ``key`` 是对象 key（题图 ``crop_key`` 优先、回退 ``source_key``；材料图 ``storage_key``），为 ``None``
    时文件缺失——Task 9 据此判 ``image_missing``。读字节、校验格式与大小（``≤ 4`` 张、``≤ 8 MB``）也在那边。
    """

    id: UUID
    origin: Literal["question", "material"]
    key: str | None
    #: 题图取原题的 ``page_number``（资产行本身只挂 ``page_id``），材料图取它自己的。
    page_number: int


@dataclass(frozen=True, slots=True)
class VariationSourceRow:
    question: Question
    document: Document
    #: ``COALESCE(节学科, 文档学科)``，空串当空。
    subject: str | None
    #: 在题库里：``approved`` 且文档 ``complete``（R25）。
    in_bank: bool
    snapshot: SourceSnapshot
    #: 所属材料的正文，无材料为空串（R10：进提示词、不进哈希）。
    material_content: str
    #: 题面图 / 选项图在前（``position, created_at, id``），材料图在后（同一排序）。
    image_assets: list[ImageRef]


async def load_variation_source(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    question_id: UUID,
    lock: bool = False,
    check_visibility: bool = False,
    user_id: UUID | None = None,
) -> VariationSourceRow | None:
    """读一道原题的快照；不存在（或不属于本租户）→ ``None``。

    ``check_visibility=True``（A5b）：改按 ``question_visible_condition(tenant_id, user_id)`` 取题——同校别的
    老师的私人题当作不存在；平台 ``public`` 题可以做变式来源（附属行、文档改按题目自己的租户读）。默认
    ``False`` 保持只看租户（测试与不涉及调用方的内部重读用）。

    ``lock=True`` 时原题那一行 ``SELECT ... FOR UPDATE``（检查点 ③：锁住之后再重算哈希）。SQLite 编译这条
    子句时静默丢弃，PostgreSQL 上真正加行锁；只锁 ``questions`` 这一行，文档 / 标签 / 资产是普通读。
    查询条数固定：原题 1 + 文档与节 1 + 标签 1 + 题图 1，有材料时再加材料正文 1 + 材料图 1。
    """
    scope = (
        question_visible_condition(tenant_id, user_id)
        if check_visibility
        else Question.tenant_id == tenant_id
    )
    stmt = select(Question).where(Question.id == question_id, scope).execution_options(populate_existing=True)
    if lock:
        stmt = stmt.with_for_update()
    question = (await session.execute(stmt)).scalar_one_or_none()
    if question is None:
        return None
    # 平台公共题的文档 / 标签 / 题图 / 材料都在平台租户里；其余情况恒等于 ``tenant_id``。
    tenant_id = question.tenant_id

    document_row = (
        await session.execute(
            select(Document, DocumentSection.subject)
            .join(DocumentSection, DocumentSection.document_id == Document.id)
            .where(
                Document.tenant_id == tenant_id,
                Document.id == question.document_id,
                DocumentSection.id == question.section_id,
            )
            .execution_options(populate_existing=True)
        )
    ).one_or_none()
    if document_row is None:
        return None
    document, section_subject = document_row

    tag_names = (
        await session.execute(
            select(Tag.name)
            .join(QuestionTag, QuestionTag.tag_id == Tag.id)
            .where(QuestionTag.tenant_id == tenant_id, QuestionTag.question_id == question.id)
        )
    ).scalars()
    assets = list(
        (
            await session.execute(
                select(QuestionAsset.id, QuestionAsset.role, QuestionAsset.crop_key, QuestionAsset.source_key)
                .where(QuestionAsset.tenant_id == tenant_id, QuestionAsset.question_id == question.id)
                .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
            )
        ).all()
    )
    images = [
        ImageRef(id=asset_id, origin="question", key=crop or source or None, page_number=question.page_number)
        for asset_id, role, crop, source in assets
        if role in _PROMPT_IMAGE_ROLES
    ]

    material_content = ""
    if question.material_id is not None:
        material_content = (
            await session.execute(
                select(QuestionMaterial.content).where(
                    QuestionMaterial.tenant_id == tenant_id, QuestionMaterial.id == question.material_id
                )
            )
        ).scalar_one_or_none() or ""
        images.extend(
            ImageRef(id=asset_id, origin="material", key=key or None, page_number=page_number)
            for asset_id, key, page_number in (
                await session.execute(
                    select(MaterialAsset.id, MaterialAsset.storage_key, MaterialAsset.page_number)
                    .where(
                        MaterialAsset.tenant_id == tenant_id,
                        MaterialAsset.material_id == question.material_id,
                    )
                    .order_by(MaterialAsset.position, MaterialAsset.created_at, MaterialAsset.id)
                )
            ).all()
        )

    snapshot = SourceSnapshot(
        id=str(question.id),
        type=question.type.value,
        stem=question.stem,
        options=question.options,
        answer=question.answer,
        analysis=question.analysis,
        tags=sorted_tag_names(tag_names),
        assets=[
            asset_hash_key(crop_key=crop, source_key=source, asset_id=str(asset_id))
            for asset_id, _role, crop, source in assets
        ],
    )
    return VariationSourceRow(
        question=question,
        document=document,
        subject=section_subject or document.subject or None,
        in_bank=question.status is QuestionStatus.APPROVED and document.status is DocumentStatus.COMPLETE,
        snapshot=snapshot,
        material_content=material_content,
        image_assets=images,
    )


__all__ = ["ImageRef", "VariationSourceRow", "load_variation_source"]
