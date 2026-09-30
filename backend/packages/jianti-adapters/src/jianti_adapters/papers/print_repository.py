"""打印数据的数据库读取（docs/plan/12 Task 6，R12）：条目 + 题目、题图、材料与材料图。

裁剪规则（按变体去掉答案/解析/答案图/材料正文）在 ``jianti_domains.papers.print_view``；这里只取数、
组装成它的值对象——**不过滤题库状态**：打印的是卷里存的题，哪怕教师后来把某道题改回待复核、或者换了
合并组的主版本，只要条目还在 ``paper_items`` 里就照常打印（与 ``build_paper_out``/R8 的「已保存条目
原样保留」同一个道理，见 ``jianti_adapters.papers.repository``）。

查询条数固定：``load_paper`` 的两条（试卷 + 条目）+ 题目 1 条 + 题图 1 条，有材料时再加材料正文 /
材料图各 1 条——与卷里有多少题、多少材料无关。

**平台公共题（docs/plan/14 A5，R5）**：条目可以引用平台租户的题；题、题图、材料都按 ``readable_tenant_ids``
（本租户 + 平台）取，不看可见性——已进卷的公共题下架后照常打印，同校别的老师的私人题进了卷也照常打印。

``load_question_assets`` / ``load_materials`` 是公开的：docs/plan/13 的自主练习与错题本按题 id（不经试卷）
取题图与材料，复用同一套 key 选择（``crop_key`` 优先）与排序，不另写一份。
"""

from __future__ import annotations

from collections.abc import Sequence
from decimal import Decimal
from typing import Final
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.models.bank import MaterialAsset, Question, QuestionAsset, QuestionMaterial
from jianti_adapters.papers.repository import PaperRecord, load_paper
from jianti_domains.enums import AssetRole
from jianti_domains.papers.print_view import PrintAsset, PrintItem, PrintMaterial

#: 材料图没有 ``label`` 列（只由「待绑定图片 → 绑成材料的图」产生），照 ``bank_schemas`` 的说明统一给文案。
MATERIAL_ASSET_LABEL: Final = "材料图"


def _asset_key(crop_key: str | None, source_key: str | None) -> str | None:
    return crop_key or source_key or None


async def _load_questions(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> dict[UUID, Question]:
    if not question_ids:
        return {}
    rows = await session.execute(
        select(Question).where(
            Question.tenant_id.in_(readable_tenant_ids(tenant_id)), Question.id.in_(list(question_ids))
        )
    )
    return {question.id: question for question in rows.scalars()}


async def load_question_assets(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> dict[UUID, list[PrintAsset]]:
    """一批题的题图，``ORDER BY position, created_at, id``。一条查询。"""
    if not question_ids:
        return {}
    rows = await session.execute(
        select(QuestionAsset)
        .where(
            QuestionAsset.tenant_id.in_(readable_tenant_ids(tenant_id)),
            QuestionAsset.question_id.in_(list(question_ids)),
        )
        .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
    )
    assets: dict[UUID, list[PrintAsset]] = {}
    for asset in rows.scalars():
        key = _asset_key(asset.crop_key, asset.source_key)
        if key is None:
            # 没有任何存储 key 的题图（异常数据）——打印没有可展示的图，跳过。
            continue
        assets.setdefault(asset.question_id, []).append(
            PrintAsset(
                id=asset.id,
                role=asset.role,
                option_key=asset.option_key,
                label=asset.label,
                storage_key=key,
                width=asset.native_width,
                height=asset.native_height,
            )
        )
    return assets


async def load_materials(
    session: AsyncSession, *, tenant_id: UUID, material_ids: Sequence[UUID]
) -> dict[UUID, PrintMaterial]:
    """这些题所属的材料正文 + 材料图。两条查询（材料 id 为空时零条）。"""
    ids = list(dict.fromkeys(material_ids))
    if not ids:
        return {}
    content_rows = await session.execute(
        select(QuestionMaterial.id, QuestionMaterial.content).where(
            QuestionMaterial.tenant_id.in_(readable_tenant_ids(tenant_id)), QuestionMaterial.id.in_(ids)
        )
    )
    contents = {material_id: content for material_id, content in content_rows.all()}
    asset_rows = await session.execute(
        select(MaterialAsset)
        .where(
            MaterialAsset.tenant_id.in_(readable_tenant_ids(tenant_id)), MaterialAsset.material_id.in_(ids)
        )
        .order_by(MaterialAsset.position, MaterialAsset.created_at, MaterialAsset.id)
    )
    assets: dict[UUID, list[PrintAsset]] = {}
    for asset in asset_rows.scalars():
        assets.setdefault(asset.material_id, []).append(
            PrintAsset(
                id=asset.id,
                # 材料图没有 role/optionKey 这两个概念（``PrintMaterialOut`` 的资产模型也没有这两个
                # 字段），这里填一个不影响任何裁剪判定的占位值——``strip_for_variant`` 只按
                # ``PrintVariant`` 整体清空材料的 ``assets``，从不按 role 过滤材料图。
                role=AssetRole.QUESTION,
                option_key=None,
                label=MATERIAL_ASSET_LABEL,
                storage_key=asset.storage_key,
                width=asset.native_width,
                height=asset.native_height,
            )
        )
    return {
        material_id: PrintMaterial(id=material_id, content=content, assets=tuple(assets.get(material_id, ())))
        for material_id, content in contents.items()
    }


def _options(question: Question) -> tuple[tuple[str, str], ...]:
    return tuple(
        (str(option.get("key", "")), str(option.get("content", ""))) for option in question.options or ()
    )


async def load_print_rows(
    session: AsyncSession, *, tenant_id: UUID, paper_id: UUID
) -> tuple[PaperRecord, list[PrintItem], list[PrintMaterial]]:
    """一份试卷的打印原始数据（未经变体裁剪、未签名）。

    不存在 / 跨租户 → ``NotFoundError``（``load_paper``）。
    """
    record = await load_paper(session, tenant_id=tenant_id, paper_id=paper_id)
    question_ids = [item.question_id for item in record.items]
    questions = await _load_questions(session, tenant_id=tenant_id, question_ids=question_ids)
    assets = await load_question_assets(session, tenant_id=tenant_id, question_ids=question_ids)
    material_ids = [
        question.material_id for question in questions.values() if question.material_id is not None
    ]
    materials = await load_materials(session, tenant_id=tenant_id, material_ids=material_ids)

    items: list[PrintItem] = []
    material_order: list[UUID] = []
    for item in record.items:
        question = questions.get(item.question_id)
        if question is None:
            # 外键 RESTRICT 保证条目引用的题都在；防御性地跳过找不到的，同 ``build_paper_out``。
            continue
        if question.material_id is not None and question.material_id not in material_order:
            material_order.append(question.material_id)
        items.append(
            PrintItem(
                question_id=question.id,
                section_id=item.section_id,
                score=Decimal(str(item.score)),
                type=question.type,
                stem=question.stem,
                options=_options(question),
                answer=question.answer,
                analysis=question.analysis,
                answer_status=question.answer_status,
                material_id=question.material_id,
                assets=tuple(assets.get(question.id, ())),
            )
        )
    # 材料按它在卷面上第一次出现的顺序排列（与题目组内相邻这一不变量一致），不是任意的查询顺序。
    ordered_materials = [materials[material_id] for material_id in material_order if material_id in materials]
    return record, items, ordered_materials


__all__ = ["MATERIAL_ASSET_LABEL", "load_materials", "load_print_rows", "load_question_assets"]
