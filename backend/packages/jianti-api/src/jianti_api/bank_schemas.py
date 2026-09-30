"""题库卡片的响应模型 ``BankQuestionOut`` 与组装函数（docs/rebuild/11 §4.2，Task 7）。

``GET /bank/overview`` 的 ``items``、``GET /questions/approved``（组卷选题）与变式采用的回执（Task 10）
三处共用。``BankQuestionOut = QuestionOut + {document, assets, material, isVariation, variation,
variationBlockedReason}``：``QuestionOut`` 那一半（含 10f 的 ``sources``/``merge``/``mergeOptOut``）照旧经
``question_schemas._question_out`` 组出，与审核台、``listQuestions`` 同一份逻辑，这里不另写。

不 import 任何路由模块（``jianti_api.routers`` 的 ``__init__`` 会 import 全部路由，其中就有用本模块的
``bank.py``/``questions.py``）——见 ``question_schemas`` 的说明。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Literal
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.question_groups import load_provenance
from jianti_adapters.bank.search_repository import CardDetails, CardDocument, load_card_details
from jianti_adapters.db.enums import AssetKind, AssetRole, DocumentStatus, QuestionStatus
from jianti_adapters.db.models.bank import Question
from jianti_api.files_acl import sign_document_download_urls
from jianti_api.question_schemas import QuestionOut, _question_out, load_question_tags
from jianti_api.schemas import CamelModel
from jianti_domains.bank.provenance import is_variation_question
from jianti_domains.bank.variation_rules import VariationRuleError, parse_stored_review
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME, ineligibility_reason
from jianti_domains.enums import VariationReviewStatus
from jianti_domains.ports import StoragePort

#: 材料图没有 ``label`` 列（``material_assets`` 只由「待绑定图片 → 绑成材料的图」产生），统一给这个文案。
MATERIAL_ASSET_LABEL = "材料图"

VariationBlockedReason = Literal["not_approved", "needs_review", "is_variation", "answer_missing"]


class BankQuestionDocumentOut(CamelModel):
    """卡片（主版本）**自己**的文档。``subject`` 是 ``COALESCE(节学科, 文档学科)``（多学科卷按节分开）。"""

    document_id: UUID
    document_name: str
    subject: str | None
    grade: str | None
    year: int | None
    exam_type: str | None
    region: str | None
    textbook: str | None
    school: str | None
    #: ``generated`` = 变式采用时合成的文档（``mime_type = application/x-jianti-generated``）。
    origin: Literal["original", "generated"]
    #: 原卷 PDF 已被移除（合成文档恒为真）。
    source_removed: bool


class BankQuestionAssetOut(CamelModel):
    """题卡上的一张题图。``role = answer`` 的图也在这里（标对 role，前端只在解析里显示）。"""

    id: UUID
    role: AssetRole
    option_key: str | None
    kind: AssetKind
    label: str
    #: 现场签发、不落库（预签名 URL 会过期）；``cropKey``/``sourceKey`` 都空时为 ``null``。
    image_url: str | None
    #: 原始像素宽高（``native_width``/``native_height``），组卷/打印排版要用；无值时为 ``null``
    #: （docs/plan/12 §4.2，Task 6）。
    width: int | None = None
    height: int | None = None


class BankMaterialAssetOut(CamelModel):
    id: UUID
    label: str
    image_url: str | None
    width: int | None = None
    height: int | None = None


class BankMaterialOut(CamelModel):
    """卡片所属的共用材料（10d §三）。材料本身不作为题库条目出现。"""

    id: UUID
    content: str
    assets: list[BankMaterialAssetOut]
    #: 同一则材料下、在题库里的**卡片** id，按 ``material_order``——「选中整组」用。
    member_question_ids: list[UUID]


class VariationReviewOut(CamelModel):
    """变式的审校记录（§4.2）。变式运行的候选题（``VariationRunOut``，Task 9）复用这一个模型。"""

    mode: Literal["rules", "multi_agent"]
    status: VariationReviewStatus
    score: int | None
    issues: list[str]
    reviewer: str | None


class BankVariationOut(CamelModel):
    """变式题的来历：``variation_kind = "{difficulty}:{changeNote}"``（第一个冒号拆开）。"""

    difficulty: str
    change_note: str
    review_status: VariationReviewStatus | None
    review: VariationReviewOut | None


class BankQuestionOut(QuestionOut):
    document: BankQuestionDocumentOut
    #: ``position, createdAt, id`` 序。
    assets: list[BankQuestionAssetOut]
    material: BankMaterialOut | None
    is_variation: bool
    variation: BankVariationOut | None
    #: 为什么不能从这道题生成变式；``null`` = 可以（题图的四种原因要读文件，生成时才判）。
    variation_blocked_reason: VariationBlockedReason | None


def _document_out(document: CardDocument) -> BankQuestionDocumentOut:
    return BankQuestionDocumentOut(
        document_id=document.document_id,
        document_name=document.name,
        subject=document.subject,
        grade=document.grade,
        year=document.year,
        exam_type=document.exam_type,
        region=document.region,
        textbook=document.textbook,
        school=document.school,
        origin="generated" if document.mime_type == GENERATED_DOCUMENT_MIME else "original",
        source_removed=document.source_removed_at is not None,
    )


def _review_status(value: str | None) -> VariationReviewStatus | None:
    try:
        return VariationReviewStatus(value) if value else None
    except ValueError:
        return None


def _variation_out(question: Question) -> BankVariationOut:
    difficulty, _, change_note = (question.variation_kind or "").partition(":")
    review: VariationReviewOut | None = None
    if question.variation_review is not None:
        try:
            record = parse_stored_review(question.variation_review)
        except VariationRuleError:
            # 读路径不因为一条坏的历史审校记录让整页 500——这条记录本身在采用 / 导入时已被校验过。
            record = None
        if record is not None:
            review = VariationReviewOut.model_validate(record.to_json())
    return BankVariationOut(
        difficulty=difficulty,
        change_note=change_note,
        review_status=_review_status(question.variation_review_status),
        review=review,
    )


def _asset_key(crop_key: str | None, source_key: str | None) -> str | None:
    return crop_key or source_key or None


async def _sign(
    session: AsyncSession, storage: StoragePort, *, tenant_id: UUID, details: CardDetails
) -> dict[str, str | None]:
    """整批题图 + 材料图一次授权、一次签名。"""
    keys: list[str | None] = [
        _asset_key(asset.crop_key, asset.source_key) for assets in details.assets.values() for asset in assets
    ]
    keys.extend(asset.storage_key for material in details.materials.values() for asset in material.assets)
    urls = await sign_document_download_urls(session, storage, tenant_id=tenant_id, keys=keys)
    return {key: url for key, url in zip(keys, urls, strict=True) if key is not None}


async def build_bank_questions(
    session: AsyncSession,
    storage: StoragePort,
    *,
    tenant_id: UUID,
    user_id: UUID | None,
    questions: Sequence[Question],
) -> list[BankQuestionOut]:
    """一批题（按传入顺序）→ ``BankQuestionOut``。查询条数固定，不随题数增长：

    标签 1、来源 1~3（``load_provenance``）、文档与节 1、题图 1、有材料时材料 3、签名前的归属校验 0~3。

    ``questions`` 由调用方选好（题库：A5 可见性；试卷条目：R5 已引用），可以含平台公共题——附属行按
    ``readable_tenant_ids`` 取；``user_id`` 只用来算材料里「同材料的卡片」（调用方自己的卡片）。
    """
    if not questions:
        return []
    tags = await load_question_tags(
        session, [question.id for question in questions], tenant_id=tenant_id, include_platform=True
    )
    provenance = await load_provenance(
        session, tenant_id=tenant_id, questions=questions, include_platform=True
    )
    details = await load_card_details(session, tenant_id=tenant_id, user_id=user_id, questions=questions)
    urls = await _sign(session, storage, tenant_id=tenant_id, details=details)

    items: list[BankQuestionOut] = []
    for question in questions:
        base = _question_out(question, tags.get(question.id, []), provenance.get(question.id))
        document = details.documents[question.section_id]
        is_variation = is_variation_question(
            parent_question_id=question.parent_question_id,
            parent_external_id=question.parent_external_id,
            variation_kind=question.variation_kind,
            variation_review=question.variation_review,
        )
        material = details.materials.get(question.material_id) if question.material_id is not None else None
        items.append(
            BankQuestionOut.model_validate(
                {
                    **dict(base),
                    "document": _document_out(document),
                    "assets": [
                        BankQuestionAssetOut(
                            id=asset.id,
                            role=asset.role,
                            option_key=asset.option_key,
                            kind=asset.kind,
                            label=asset.label,
                            image_url=urls.get(_asset_key(asset.crop_key, asset.source_key) or ""),
                            width=asset.native_width,
                            height=asset.native_height,
                        )
                        for asset in details.assets.get(question.id, [])
                    ],
                    "material": None
                    if material is None
                    else BankMaterialOut(
                        id=material.id,
                        content=material.content,
                        assets=[
                            BankMaterialAssetOut(
                                id=asset.id,
                                label=MATERIAL_ASSET_LABEL,
                                image_url=urls.get(asset.storage_key),
                                width=asset.native_width,
                                height=asset.native_height,
                            )
                            for asset in material.assets
                        ],
                        member_question_ids=list(material.member_question_ids),
                    ),
                    "is_variation": is_variation,
                    "variation": _variation_out(question) if is_variation else None,
                    "variation_blocked_reason": ineligibility_reason(
                        in_bank=question.status is QuestionStatus.APPROVED
                        and document.status is DocumentStatus.COMPLETE,
                        needs_human_review=question.needs_human_review,
                        is_variation=is_variation,
                        answer_status=question.answer_status.value,
                    ),
                }
            )
        )
    return items


__all__ = [
    "MATERIAL_ASSET_LABEL",
    "BankMaterialAssetOut",
    "BankMaterialOut",
    "BankQuestionAssetOut",
    "BankQuestionDocumentOut",
    "BankQuestionOut",
    "BankVariationOut",
    "VariationBlockedReason",
    "VariationReviewOut",
    "build_bank_questions",
]
