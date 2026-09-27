"""``jianti_domains.papers.print_view.strip_for_variant``（docs/plan/12 R12，Task 6 Step 1）。"""

from __future__ import annotations

from dataclasses import replace
from decimal import Decimal
from uuid import uuid4

from jianti_domains.enums import AnswerStatus, AssetRole, QuestionType
from jianti_domains.papers.print_view import (
    PrintAsset,
    PrintItem,
    PrintMaterial,
    PrintVariant,
    strip_for_variant,
)


def _asset(role: AssetRole, *, option_key: str | None = None) -> PrintAsset:
    return PrintAsset(
        id=uuid4(),
        role=role,
        option_key=option_key,
        label="题图",
        storage_key=f"documents/{uuid4()}/crops/{uuid4()}/{uuid4()}.jpg",
        width=800,
        height=600,
    )


def _item(**overrides: object) -> PrintItem:
    defaults: dict[str, object] = {
        "question_id": uuid4(),
        "section_id": "choice",
        "score": Decimal("4"),
        "type": QuestionType.SINGLE,
        "stem": "题干",
        "options": (("A", "选项 A"), ("B", "选项 B")),
        "answer": "A",
        "analysis": "解析文本",
        "answer_status": AnswerStatus.PRESENT,
        "material_id": None,
        "assets": (
            _asset(AssetRole.QUESTION),
            _asset(AssetRole.OPTION, option_key="A"),
            _asset(AssetRole.ANSWER),
        ),
    }
    defaults.update(overrides)
    return PrintItem(**defaults)  # type: ignore[arg-type]


def _material(**overrides: object) -> PrintMaterial:
    defaults: dict[str, object] = {
        "id": uuid4(),
        "content": "阅读下面这段材料……",
        "assets": (_asset(AssetRole.QUESTION),),
    }
    defaults.update(overrides)
    return PrintMaterial(**defaults)  # type: ignore[arg-type]


# ── student ──────────────────────────────────────────────────────────


def test_student_variant_clears_answer_and_analysis() -> None:
    item = _item()
    stripped_items, _ = strip_for_variant([item], [], PrintVariant.STUDENT)
    assert stripped_items[0].answer is None
    assert stripped_items[0].analysis is None


def test_student_variant_drops_answer_role_assets_but_keeps_question_and_option() -> None:
    item = _item()
    stripped_items, _ = strip_for_variant([item], [], PrintVariant.STUDENT)
    roles = [asset.role for asset in stripped_items[0].assets]
    assert AssetRole.ANSWER not in roles
    assert roles == [AssetRole.QUESTION, AssetRole.OPTION]


def test_student_variant_keeps_material_content_and_assets() -> None:
    material = _material()
    _, stripped_materials = strip_for_variant([], [material], PrintVariant.STUDENT)
    assert stripped_materials[0].content == material.content
    assert stripped_materials[0].assets == material.assets


# ── answers ──────────────────────────────────────────────────────────


def test_answers_variant_keeps_every_asset_including_answer_role() -> None:
    item = _item()
    stripped_items, _ = strip_for_variant([item], [], PrintVariant.ANSWERS)
    assert stripped_items[0] == item
    roles = [asset.role for asset in stripped_items[0].assets]
    assert AssetRole.ANSWER in roles


def test_answers_variant_clears_material_content_and_assets() -> None:
    material = _material()
    _, stripped_materials = strip_for_variant([], [material], PrintVariant.ANSWERS)
    assert stripped_materials[0].content is None
    assert stripped_materials[0].assets == ()
    assert stripped_materials[0].id == material.id


# ── 输入不被修改（frozen） ──────────────────────────────────────────────


def test_inputs_are_not_mutated() -> None:
    item = _item()
    material = _material()
    original_item = replace(item)
    original_material = replace(material)

    strip_for_variant([item], [material], PrintVariant.STUDENT)
    strip_for_variant([item], [material], PrintVariant.ANSWERS)

    assert item == original_item
    assert material == original_material
