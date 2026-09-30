"""平台公共题库（docs/plan/14 D1，决策 E2，裁定 R5）：采纳、运营端列表 / 下架 / 重新上架的取数与落库。

## 采纳 = 复制到平台租户

``adopt_question`` 把一道**校本题**（任一学校租户、``visibility = 'school'``、已入库）复制进平台租户
（``PLATFORM_TENANT_ID``，docs/rebuild/04 决策 1）：合成文档 / 节 / 题目（``visibility = 'public'``、
``adopted_from_id = 源题``、``created_by = NULL``）/ 题图（对象复制进公开桶）/ 标签（平台租户的 ``tags`` 行，
get-or-create）/ 共用材料（整则材料复制一次，同一份卷里后采纳的小题挂到同一则）。**源题一个字段都不改**。

各租户之后按 ``question_id`` **引用**这道公共题（``paper_items.question_id`` 直接指向它，不复制，
docs/rebuild/14 §4.1），所以公共题不能删（外键 RESTRICT），只能下架（R5：平台租户内改回 ``private``，
已进卷 / 已布置的照常可读，``jianti_adapters.bank.visibility``）。

**合成文档的粒度：一份源文档一份**（``jianti_domains.bank.public_bank`` 的说明）。映射不另建表：同一份源文档
里已采纳过的题（``questions.adopted_from_id`` 反查）落在哪份合成文档，后来的就落在哪份；节按源节的
``ordinal`` 一一对应。源题被删后（``adopted_from_id`` 置空）映射随之消失，下次采纳同卷的题会新建一份合成
文档——只是多一份文档，不影响正确性。

**并发与幂等**：先 ``SELECT … FOR UPDATE`` 锁住源文档行（同一份卷的采纳串行，合成文档 / 节 / 材料
不会建两份），
锁内再查「已采纳」——已采纳直接返回那道公共题（``created = False``）。``uq_questions_adopted_from_id`` 部分
唯一索引是最后一道兜底。

**对象存储**：题图 key 必须挂在**合成文档**下（``files_acl`` 按文档归属授权，别的文档的 key 会 404），所以逐个
复制源对象（私有文档桶 → 公开桶）。复制发生在写库之前；任何一步失败都会删掉本次已复制的对象再把异常抛出，
调用方回滚事务。成功返回后若调用方的提交失败，调用方用 ``AdoptResult.copied`` 调 ``discard_copied_objects``。

**不泄露来源租户**：合成文档名不含源文档名，``source_school`` 置空。只有运营端列表会带
``adoptedFromTenantName``（``list_public_questions``）。
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final, Literal
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, Select, exists, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from jianti_adapters.bank.question_groups import in_bank_condition
from jianti_adapters.bank.search_repository import _stage_condition, question_subject
from jianti_adapters.bank.tags import get_or_create_tags
from jianti_adapters.db.enums import DocumentStatus, QuestionStatus, QuestionVisibility, TagSource
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionTag,
    Tag,
)
from jianti_adapters.db.models.identity import Tenant
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.db.models.papers import PaperItem
from jianti_adapters.db.models.teaching import AssignmentItem
from jianti_core.errors import AdoptAssetMissingError, NotFoundError, QuestionNotInBankError
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.bank.public_bank import (
    PUBLIC_BANK_DOCUMENT_MIME,
    deduplicated_number,
    public_document_name,
)
from jianti_domains.bank.search import escape_like
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import (
    LIMITS,
    Bucket,
    DocumentKey,
    Purpose,
    bucket_for,
    crop_key,
    generated_key,
    page_key,
    parse_key,
    xobject_key,
)
from jianti_domains.taxonomy import EducationStage

_logger = logging.getLogger(__name__)

_LIKE_ESCAPE: Final = "\\"
_CONTENT_TYPES: Final[dict[str, str]] = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}

PublicStatus = Literal["public", "taken_down"]


# ── 采纳 ──────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AdoptResult:
    #: 平台租户里的那道公共题（新建的，或早已采纳过的那一道）。
    question: Question
    #: ``False`` = 早已采纳过（幂等返回），本次什么都没写。
    created: bool
    #: 本次复制进公开桶的对象 key（调用方提交失败时清理用）。
    copied: tuple[str, ...] = ()


@dataclass(slots=True)
class _Copier:
    """把源对象复制进公开桶，记下写过的 key；同一个源 key（共用的 XObject / 页图）只复制一次。"""

    storage: StoragePort
    source_tenant: UUID
    written: list[str] = field(default_factory=list)
    mapped: dict[str, str] = field(default_factory=dict)

    async def copy(self, source_key: str, target_key: str) -> str:
        if source_key in self.mapped:
            return self.mapped[source_key]
        parsed = parse_key(source_key)
        if not isinstance(parsed, DocumentKey):
            raise AdoptAssetMissingError(key=source_key)
        bucket = bucket_for(parsed, tenant_id=self.source_tenant)
        stat = await self.storage.stat(source_key, bucket=bucket)
        if stat is None:
            raise AdoptAssetMissingError(key=source_key)
        data = await self.storage.get_bytes(
            source_key, bucket=bucket, max_bytes=LIMITS[parsed.purpose].max_bytes
        )
        content_type = stat.content_type or _CONTENT_TYPES.get(parsed.extension, "application/octet-stream")
        # 先记 key 再写：写到一半失败的对象也在清理范围里（删一个不存在的对象是空操作）。
        self.written.append(target_key)
        await self.storage.put_bytes(target_key, data, bucket=Bucket.PUBLIC, content_type=content_type)
        self.mapped[source_key] = target_key
        return target_key


def _target_key(source_key: str, *, document_id: UUID, scope_id: UUID, asset_id: UUID) -> str:
    """源对象在合成文档下的新 key（``scope_id`` = 新题 id 或新材料 id）。"""
    parsed = parse_key(source_key)
    if not isinstance(parsed, DocumentKey):
        raise AdoptAssetMissingError(key=source_key)
    if parsed.purpose is Purpose.CROP:
        return crop_key(document_id, scope_id, asset_id)
    if parsed.purpose is Purpose.GENERATED:
        return generated_key(document_id, scope_id, f"a{asset_id.hex}")
    if parsed.purpose is Purpose.XOBJECT and parsed.sha256 is not None:
        return xobject_key(document_id, parsed.sha256, parsed.extension)
    if parsed.purpose is Purpose.PAGE and parsed.sha256 is not None and parsed.page_number is not None:
        return page_key(document_id, parsed.page_number, parsed.sha256, parsed.extension)
    # 原卷 PDF 从不挂在题上；脏数据按「缺图」处理，不复制。
    raise AdoptAssetMissingError(key=source_key)


async def discard_copied_objects(storage: StoragePort, keys: Sequence[str]) -> None:
    """尽力删除本次复制进公开桶的对象（采纳失败 / 调用方提交失败时）。存储故障只记日志，不覆盖原异常。"""
    unique = [key for key in dict.fromkeys(keys) if key]
    if not unique:
        return
    try:
        await storage.delete_many(unique, bucket=Bucket.PUBLIC)
    except Exception:
        _logger.warning("public_bank_copy_cleanup_failed", extra={"count": len(unique)})


async def _existing_copy(session: AsyncSession, source_id: UUID) -> Question | None:
    return (
        await session.execute(
            select(Question).where(
                Question.tenant_id == PLATFORM_TENANT_ID, Question.adopted_from_id == source_id
            )
        )
    ).scalar_one_or_none()


async def _platform_document(
    session: AsyncSession, *, source_document: Document, subject: str | None
) -> Document:
    """这份源文档对应的合成文档（没有就建一份）。"""
    source = aliased(Question)
    document_id = (
        await session.execute(
            select(Question.document_id)
            .join(source, source.id == Question.adopted_from_id)
            .where(Question.tenant_id == PLATFORM_TENANT_ID, source.document_id == source_document.id)
            .limit(1)
        )
    ).scalar_one_or_none()
    if document_id is not None:
        document = await session.get(Document, document_id)
        if document is not None:
            return document
    document = Document(
        tenant_id=PLATFORM_TENANT_ID,
        created_by=None,
        name=public_document_name(
            subject or source_document.subject, source_document.grade, source_document.source_year
        ),
        mime_type=PUBLIC_BANK_DOCUMENT_MIME,
        status=DocumentStatus.COMPLETE,
        page_count=0,
        # 没有原卷：``source_removed_at`` 兼作写锁（同变式合成文档），任何上传 / 补页都被拒。
        source_removed_at=now(),
        subject=source_document.subject,
        grade=source_document.grade,
        source_year=source_document.source_year,
        source_exam_type=source_document.source_exam_type,
        source_region=source_document.source_region,
        source_textbook=source_document.source_textbook,
        source_school=None,
    )
    session.add(document)
    await session.flush()
    return document


async def _platform_section(
    session: AsyncSession, *, document_id: UUID, source_section: DocumentSection
) -> DocumentSection:
    section = (
        await session.execute(
            select(DocumentSection).where(
                DocumentSection.tenant_id == PLATFORM_TENANT_ID,
                DocumentSection.document_id == document_id,
                DocumentSection.ordinal == source_section.ordinal,
            )
        )
    ).scalar_one_or_none()
    if section is not None:
        return section
    section = DocumentSection(
        tenant_id=PLATFORM_TENANT_ID,
        document_id=document_id,
        ordinal=source_section.ordinal,
        label=source_section.label,
        subject=source_section.subject,
        is_question_section=source_section.is_question_section,
    )
    session.add(section)
    await session.flush()
    return section


async def _free_number(session: AsyncSession, *, section: DocumentSection, number: str) -> str:
    taken = set(
        (
            await session.execute(
                select(Question.number).where(
                    Question.document_id == section.document_id, Question.section_id == section.id
                )
            )
        ).scalars()
    )
    return deduplicated_number(number, taken)


async def _copied_material_id(session: AsyncSession, *, source_material_id: UUID) -> UUID | None:
    """这则源材料已被复制过（同材料的别的小题先采纳了）→ 平台里那则材料的 id。"""
    source = aliased(Question)
    return (
        await session.execute(
            select(Question.material_id)
            .join(source, source.id == Question.adopted_from_id)
            .where(
                Question.tenant_id == PLATFORM_TENANT_ID,
                Question.material_id.is_not(None),
                source.material_id == source_material_id,
            )
            .limit(1)
        )
    ).scalar_one_or_none()


async def _copy_material(
    session: AsyncSession,
    copier: _Copier,
    *,
    source_material_id: UUID,
    document_id: UUID,
    section_id: UUID,
) -> UUID | None:
    existing = await _copied_material_id(session, source_material_id=source_material_id)
    if existing is not None:
        return existing
    material = (
        await session.execute(select(QuestionMaterial).where(QuestionMaterial.id == source_material_id))
    ).scalar_one_or_none()
    if material is None:
        return None
    new_material_id = uuid4()
    assets = (
        (
            await session.execute(
                select(MaterialAsset)
                .where(
                    MaterialAsset.tenant_id == material.tenant_id, MaterialAsset.material_id == material.id
                )
                .order_by(MaterialAsset.position, MaterialAsset.created_at, MaterialAsset.id)
            )
        )
        .scalars()
        .all()
    )
    copies: list[tuple[MaterialAsset, UUID, str]] = []
    for asset in assets:
        asset_id = uuid4()
        target = _target_key(
            asset.storage_key, document_id=document_id, scope_id=new_material_id, asset_id=asset_id
        )
        copies.append((asset, asset_id, await copier.copy(asset.storage_key, target)))
    session.add(
        QuestionMaterial(
            id=new_material_id,
            tenant_id=PLATFORM_TENANT_ID,
            document_id=document_id,
            section_id=section_id,
            ordinal=material.ordinal,
            content=material.content,
            page_number=material.page_number,
            regions=list(material.regions),
            origin=material.origin,
        )
    )
    await session.flush()
    for asset, asset_id, key in copies:
        session.add(
            MaterialAsset(
                id=asset_id,
                tenant_id=PLATFORM_TENANT_ID,
                material_id=new_material_id,
                page_id=None,
                page_number=asset.page_number,
                bbox=dict(asset.bbox),
                storage_key=key,
                source=asset.source,
                native_width=asset.native_width,
                native_height=asset.native_height,
                position=asset.position,
            )
        )
    return new_material_id


async def adopt_question(
    session: AsyncSession,
    storage: StoragePort,
    *,
    source_question_id: UUID,
    actor: UUID | None = None,
) -> AdoptResult:
    """把一道校本题采纳进平台公共题库（见模块说明）。**不提交**——调用方提交（或回滚）。

    错误：源题不存在 / 在平台租户 / 不是 ``school``（私人题运营看不到）→ ``NotFoundError``；
    未入库（未通过或文档未完成审核）→ ``QuestionNotInBankError``；题图对象缺失 → ``AdoptAssetMissingError``。
    已采纳过 → 返回那道公共
    题（``created = False``），不看源题此刻的可见性（幂等）。

    ``actor``（运营用户 id）只用于日志；公共题的 ``created_by`` 恒为空（它不属于任何教师）。
    """
    source = (
        await session.execute(
            select(Question).where(
                Question.id == source_question_id, Question.tenant_id != PLATFORM_TENANT_ID
            )
        )
    ).scalar_one_or_none()
    if source is None:
        raise NotFoundError()
    # 锁住源文档：同一份卷的采纳串行（合成文档 / 节 / 材料只建一份，「已采纳」判断不被并发穿透）。
    source_document = (
        await session.execute(select(Document).where(Document.id == source.document_id).with_for_update())
    ).scalar_one()

    existing = await _existing_copy(session, source.id)
    if existing is not None:
        return AdoptResult(question=existing, created=False)

    if source.visibility != QuestionVisibility.SCHOOL:
        raise NotFoundError()
    if source.status != QuestionStatus.APPROVED or source_document.status != DocumentStatus.COMPLETE:
        raise QuestionNotInBankError("只有已入库的校本题才能采纳", question_ids=[str(source.id)])

    source_section = (
        await session.execute(select(DocumentSection).where(DocumentSection.id == source.section_id))
    ).scalar_one()
    document = await _platform_document(
        session, source_document=source_document, subject=source_section.subject
    )
    section = await _platform_section(session, document_id=document.id, source_section=source_section)

    copier = _Copier(storage=storage, source_tenant=source.tenant_id)
    try:
        new_id = uuid4()
        material_id: UUID | None = None
        if source.material_id is not None:
            material_id = await _copy_material(
                session,
                copier,
                source_material_id=source.material_id,
                document_id=document.id,
                section_id=section.id,
            )

        assets = (
            (
                await session.execute(
                    select(QuestionAsset)
                    .where(
                        QuestionAsset.tenant_id == source.tenant_id, QuestionAsset.question_id == source.id
                    )
                    .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
                )
            )
            .scalars()
            .all()
        )
        asset_rows: list[QuestionAsset] = []
        for asset in assets:
            display = asset.crop_key or asset.source_key
            if not display:
                continue
            asset_id = uuid4()
            key = await copier.copy(
                display, _target_key(display, document_id=document.id, scope_id=new_id, asset_id=asset_id)
            )
            # 只复制展示用的那一张（``crop_key`` 优先）：``source_key`` 常指向整页渲染图，整页可能印着校名，
            # 公共题也不支持重新裁剪，没有理由把整页复制进公开桶。
            asset_rows.append(
                QuestionAsset(
                    id=asset_id,
                    tenant_id=PLATFORM_TENANT_ID,
                    question_id=new_id,
                    page_id=None,
                    kind=asset.kind,
                    role=asset.role,
                    option_key=asset.option_key,
                    label=asset.label,
                    source_key=None if asset.crop_key else key,
                    crop_key=key if asset.crop_key else None,
                    source=asset.source,
                    native_width=asset.native_width,
                    native_height=asset.native_height,
                    bbox=dict(asset.bbox),
                    position=asset.position,
                )
            )

        tag_rows = (
            await session.execute(
                select(Tag.name, QuestionTag.source)
                .join(QuestionTag, QuestionTag.tag_id == Tag.id)
                .where(QuestionTag.question_id == source.id, Tag.tenant_id == source.tenant_id)
                .order_by(Tag.name)
            )
        ).all()

        session.add(
            Question(
                id=new_id,
                tenant_id=PLATFORM_TENANT_ID,
                document_id=document.id,
                section_id=section.id,
                created_by=None,
                number=await _free_number(session, section=section, number=source.number),
                type=source.type,
                stem=source.stem,
                options=None if source.options is None else list(source.options),
                answer=source.answer,
                analysis=source.analysis,
                answer_status=source.answer_status,
                page_number=source.page_number,
                bbox=dict(source.bbox),
                status=QuestionStatus.APPROVED,
                needs_human_review=False,
                confidence=source.confidence,
                score=source.score,
                visibility=QuestionVisibility.PUBLIC,
                material_id=material_id,
                material_order=source.material_order if material_id is not None else None,
                adopted_from_id=source.id,
            )
        )
        await session.flush()
        session.add_all(asset_rows)
        names = [name for name, _source in tag_rows]
        tags = await get_or_create_tags(session, tenant_id=PLATFORM_TENANT_ID, names=names)
        for tag, (_name, tag_source) in zip(tags, tag_rows, strict=True):
            session.add(
                QuestionTag(
                    tenant_id=PLATFORM_TENANT_ID,
                    question_id=new_id,
                    tag_id=tag.id,
                    source=tag_source or TagSource.MANUAL,
                )
            )
        await session.flush()
    except BaseException:
        await discard_copied_objects(storage, copier.written)
        raise

    question = await session.get(Question, new_id)
    if question is None:  # 刚 flush 过，不可能发生
        raise NotFoundError()
    _logger.info(
        "public_question_adopted",
        extra={"source_question_id": str(source.id), "question_id": str(new_id), "actor": str(actor)},
    )
    return AdoptResult(question=question, created=True, copied=tuple(copier.written))


# ── 下架 / 重新上架 ────────────────────────────────────────────────────────────


def _public_bank_question(question_id: UUID) -> list[ColumnElement[bool]]:
    """平台租户、在公共题库合成文档里的题（``adopted_from_id`` 会因源题被删而置空，不能用它判定）。"""
    return [
        Question.id == question_id,
        Question.tenant_id == PLATFORM_TENANT_ID,
        exists(
            select(Document.id).where(
                Document.id == Question.document_id, Document.mime_type == PUBLIC_BANK_DOCUMENT_MIME
            )
        ),
    ]


async def get_public_question(session: AsyncSession, question_id: UUID) -> Question | None:
    return (
        await session.execute(select(Question).where(*_public_bank_question(question_id)))
    ).scalar_one_or_none()


async def set_public_visibility(
    session: AsyncSession, *, question_id: UUID, visibility: QuestionVisibility
) -> tuple[Question, bool]:
    """下架（→ ``private``）/ 重新上架（→ ``public``）。返回 ``(题, 是否真的改了)``。

    不是公共题库的题 → 404。
    """
    question = await get_public_question(session, question_id)
    if question is None:
        raise NotFoundError()
    if question.visibility == visibility:
        return question, False
    await session.execute(
        update(Question)
        .where(Question.id == question_id, Question.tenant_id == PLATFORM_TENANT_ID)
        .values(visibility=visibility, updated_at=now())
        .execution_options(synchronize_session=False)
    )
    refreshed = (
        await session.execute(
            select(Question).where(Question.id == question_id).execution_options(populate_existing=True)
        )
    ).scalar_one()
    return refreshed, True


# ── 运营端列表 ─────────────────────────────────────────────────────────────────


def _joined_card[T: tuple[Any, ...]](stmt: Select[T]) -> Select[T]:
    return stmt.join(Document, Document.id == Question.document_id).join(
        DocumentSection, DocumentSection.id == Question.section_id
    )


def _scope_filters(
    *, keyword: str | None, subject: str | None, stage: EducationStage | None
) -> list[ColumnElement[bool]]:
    filters: list[ColumnElement[bool]] = []
    if keyword:
        filters.append(Question.stem.ilike(f"%{escape_like(keyword)}%", escape=_LIKE_ESCAPE))
    if subject:
        filters.append(question_subject() == subject)
    if stage is not None:
        filters.append(_stage_condition(stage))
    return filters


@dataclass(frozen=True, slots=True)
class SchoolCandidateRow:
    question: Question
    tenant_id: UUID
    tenant_name: str
    subject: str | None
    grade: str | None
    adopted_question_id: UUID | None
    document_name: str


@dataclass(frozen=True, slots=True)
class SchoolCandidatePage:
    rows: list[SchoolCandidateRow]
    total: int


async def list_school_candidates(
    session: AsyncSession,
    *,
    tenant_id: UUID | None = None,
    keyword: str | None = None,
    subject: str | None = None,
    stage: EducationStage | None = None,
    adopted: bool | None = None,
    question_ids: Sequence[UUID] | None = None,
    offset: int = 0,
    limit: int = 30,
) -> SchoolCandidatePage:
    """跨租户的待采纳池：各学校已入库的 ``school`` 题（合并组不去重——运营按题逐个采纳）。"""
    copy = aliased(Question)
    adopted_id = (
        select(copy.id)
        .where(copy.tenant_id == PLATFORM_TENANT_ID, copy.adopted_from_id == Question.id)
        .limit(1)
        .scalar_subquery()
    )
    filters: list[ColumnElement[bool]] = [
        Question.tenant_id != PLATFORM_TENANT_ID,
        Question.visibility == QuestionVisibility.SCHOOL,
        in_bank_condition(Question, Document),
        *_scope_filters(keyword=keyword, subject=subject, stage=stage),
    ]
    if tenant_id is not None:
        filters.append(Question.tenant_id == tenant_id)
    if question_ids is not None:
        filters.append(Question.id.in_(list(question_ids)))
    is_adopted = exists(
        select(copy.id).where(copy.tenant_id == PLATFORM_TENANT_ID, copy.adopted_from_id == Question.id)
    )
    if adopted is True:
        filters.append(is_adopted)
    elif adopted is False:
        filters.append(~is_adopted)

    total = (
        await session.execute(_joined_card(select(func.count()).select_from(Question)).where(*filters))
    ).scalar_one()
    result = await session.execute(
        _joined_card(
            select(
                Question, Tenant.name, question_subject(), Document.grade, adopted_id, Document.name
            ).select_from(Question)
        )
        .join(Tenant, Tenant.id == Question.tenant_id)
        .where(*filters)
        .order_by(Question.updated_at.desc(), Question.id)
        .offset(offset)
        .limit(limit)
    )
    rows = [
        SchoolCandidateRow(
            question=question,
            tenant_id=question.tenant_id,
            tenant_name=tenant_name,
            subject=subject_,
            grade=grade,
            adopted_question_id=adopted_question_id,
            document_name=document_name,
        )
        for question, tenant_name, subject_, grade, adopted_question_id, document_name in result.all()
    ]
    return SchoolCandidatePage(rows=rows, total=int(total))


@dataclass(frozen=True, slots=True)
class PublicQuestionRow:
    question: Question
    status: PublicStatus
    subject: str | None
    grade: str | None
    adopted_from_id: UUID | None
    adopted_from_tenant_id: UUID | None
    adopted_from_tenant_name: str | None
    paper_item_count: int
    assignment_item_count: int
    adopted_at: datetime
    #: 源题所在原卷的文档名 / 题号（源题已删为 ``None``）。
    source_document_name: str | None = None
    source_number: str | None = None


@dataclass(frozen=True, slots=True)
class PublicQuestionPage:
    rows: list[PublicQuestionRow]
    total: int


async def reference_counts(
    session: AsyncSession, question_ids: Sequence[UUID]
) -> dict[UUID, tuple[int, int]]:
    """``{question_id: (paper_items 引用数, assignment_items 引用数)}``，跨全部租户。两条查询。"""
    if not question_ids:
        return {}
    ids = list(question_ids)
    papers = dict(
        (
            await session.execute(
                select(PaperItem.question_id, func.count())
                .where(PaperItem.question_id.in_(ids))
                .group_by(PaperItem.question_id)
            )
        )
        .tuples()
        .all()
    )
    assignments = dict(
        (
            await session.execute(
                select(AssignmentItem.question_id, func.count())
                .where(AssignmentItem.question_id.in_(ids))
                .group_by(AssignmentItem.question_id)
            )
        )
        .tuples()
        .all()
    )
    return {qid: (int(papers.get(qid, 0)), int(assignments.get(qid, 0))) for qid in ids}


async def list_public_questions(
    session: AsyncSession,
    *,
    status: PublicStatus | None = None,
    keyword: str | None = None,
    subject: str | None = None,
    stage: EducationStage | None = None,
    question_ids: Sequence[UUID] | None = None,
    offset: int = 0,
    limit: int = 30,
) -> PublicQuestionPage:
    """公共题库里的题（在架 ``public`` + 已下架 ``private``），带来源租户（运营专用）与引用数。"""
    source = aliased(Question)
    source_tenant = aliased(Tenant)
    source_document = aliased(Document)
    filters: list[ColumnElement[bool]] = [
        Question.tenant_id == PLATFORM_TENANT_ID,
        Document.mime_type == PUBLIC_BANK_DOCUMENT_MIME,
        *_scope_filters(keyword=keyword, subject=subject, stage=stage),
    ]
    if status == "public":
        filters.append(Question.visibility == QuestionVisibility.PUBLIC)
    elif status == "taken_down":
        filters.append(Question.visibility != QuestionVisibility.PUBLIC)
    if question_ids is not None:
        filters.append(Question.id.in_(list(question_ids)))

    total = (
        await session.execute(_joined_card(select(func.count()).select_from(Question)).where(*filters))
    ).scalar_one()
    result = (
        await session.execute(
            _joined_card(
                select(
                    Question,
                    question_subject(),
                    Document.grade,
                    source.tenant_id,
                    source_tenant.name,
                    source_document.name,
                    source.number,
                ).select_from(Question)
            )
            .outerjoin(source, source.id == Question.adopted_from_id)
            .outerjoin(source_tenant, source_tenant.id == source.tenant_id)
            .outerjoin(source_document, source_document.id == source.document_id)
            .where(*filters)
            .order_by(Question.created_at.desc(), Question.id)
            .offset(offset)
            .limit(limit)
        )
    ).all()
    counts = await reference_counts(session, [row[0].id for row in result])
    rows = [
        PublicQuestionRow(
            question=question,
            status="public" if question.visibility == QuestionVisibility.PUBLIC else "taken_down",
            subject=subject_,
            grade=grade,
            adopted_from_id=question.adopted_from_id,
            adopted_from_tenant_id=source_tenant_id,
            adopted_from_tenant_name=source_tenant_name,
            paper_item_count=counts[question.id][0],
            assignment_item_count=counts[question.id][1],
            adopted_at=question.created_at,
            source_document_name=source_doc_name,
            source_number=source_number,
        )
        for (
            question,
            subject_,
            grade,
            source_tenant_id,
            source_tenant_name,
            source_doc_name,
            source_number,
        ) in result
    ]
    return PublicQuestionPage(rows=rows, total=int(total))


__all__ = [
    "AdoptResult",
    "PublicQuestionPage",
    "PublicQuestionRow",
    "PublicStatus",
    "SchoolCandidatePage",
    "SchoolCandidateRow",
    "adopt_question",
    "discard_copied_objects",
    "get_public_question",
    "list_public_questions",
    "list_school_candidates",
    "reference_counts",
    "set_public_visibility",
]
