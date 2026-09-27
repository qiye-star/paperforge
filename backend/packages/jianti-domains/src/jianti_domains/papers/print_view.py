"""打印数据按变体裁剪（docs/plan/12 R12，Task 6）。纯逻辑，零 IO。

输入的 ``PrintItem``/``PrintMaterial`` 已经是从数据库取出来的值对象——``assets`` 上的
``storage_key`` 还是原始对象 key，**没有**签成 URL（签名要等裁剪完之后才做，学生卷因此
连一条"已经签好但不该给出"的答案图 URL 都不会产生，见 ``jianti_api.paper_schemas.
build_print_data``）。这里只做一件事：按 ``PrintVariant`` 决定哪些字段该消失。

- ``student``：每道题的 ``answer``/``analysis`` 置 ``None``、``role = answer`` 的题图消失
  （``question``/``option`` 保留）；材料的正文与材料图原样保留（材料在学生卷上要整段印出来）。
- ``answers``：每道题的全部资产原样保留（含答案图）；材料只保留 ``id``（供前端按材料分组打印
  「阅读材料（第 x～y 题）」标题），正文与材料图都清空——D2 的既定行为。

两个分支都用 ``dataclasses.replace`` 产出新对象，**不修改传入的 frozen dataclass**。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace
from decimal import Decimal
from enum import StrEnum
from uuid import UUID

from jianti_domains.enums import AnswerStatus, AssetRole, QuestionType


class PrintVariant(StrEnum):
    STUDENT = "student"
    ANSWERS = "answers"


@dataclass(frozen=True, slots=True)
class PrintAsset:
    id: UUID
    role: AssetRole
    option_key: str | None
    label: str
    #: 未签名的对象 key（``crop_key or source_key`` / ``material_assets.storage_key``）。
    storage_key: str
    width: int | None
    height: int | None


@dataclass(frozen=True, slots=True)
class PrintItem:
    question_id: UUID
    section_id: str
    score: Decimal
    type: QuestionType
    stem: str
    options: tuple[tuple[str, str], ...]
    answer: str | None
    analysis: str | None
    answer_status: AnswerStatus
    material_id: UUID | None
    assets: tuple[PrintAsset, ...]


@dataclass(frozen=True, slots=True)
class PrintMaterial:
    id: UUID
    content: str | None
    assets: tuple[PrintAsset, ...]


def _strip_item(item: PrintItem, *, variant: PrintVariant) -> PrintItem:
    if variant is PrintVariant.ANSWERS:
        return item
    kept_assets = tuple(asset for asset in item.assets if asset.role is not AssetRole.ANSWER)
    return replace(item, answer=None, analysis=None, assets=kept_assets)


def _strip_material(material: PrintMaterial, *, variant: PrintVariant) -> PrintMaterial:
    if variant is PrintVariant.STUDENT:
        return material
    return replace(material, content=None, assets=())


def strip_for_variant(
    items: Sequence[PrintItem], materials: Sequence[PrintMaterial], variant: PrintVariant
) -> tuple[list[PrintItem], list[PrintMaterial]]:
    """按 ``variant`` 裁剪一份试卷的全部条目与材料（R12）。输入序列与其元素都不被修改。"""
    stripped_items = [_strip_item(item, variant=variant) for item in items]
    stripped_materials = [_strip_material(material, variant=variant) for material in materials]
    return stripped_items, stripped_materials


__all__ = [
    "PrintAsset",
    "PrintItem",
    "PrintMaterial",
    "PrintVariant",
    "strip_for_variant",
]
