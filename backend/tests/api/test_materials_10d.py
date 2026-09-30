"""共用材料（docs/rebuild/10d §三，决策 26）：审核组合里的 ``materials`` 与三个编辑端点。

- 审核组合：每节带 ``materials``（成员题 id 按 ``materialOrder``），
  每道题带 ``materialId``/``materialOrder``；
- 设为共用材料（POST）：来源 ``manual``，成员必须是本文档同一节的题，否则 422 且一行不写；
- 改正文/成员（PATCH）：整体替换成员、来源改为 ``manual``；成员不能改成空（422）；
- 拆开（DELETE）：材料删掉，成员题回到普通题；跨文档/不存在的材料 404。
"""

from __future__ import annotations

from typing import Any, NamedTuple, cast
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import DocumentStatus, MaterialOrigin, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question, QuestionMaterial
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from tests.api.conftest import MintTokenFn, SeededTeacher


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class SeededMaterials(NamedTuple):
    document_id: UUID
    section_id: UUID
    other_section_id: UUID
    auto_material_id: UUID
    questions: dict[str, UUID]
    other_section_question: UUID


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_materials(
    session_factory: async_sessionmaker[AsyncSession], seeded_teacher: SeededTeacher
) -> SeededMaterials:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="材料样卷",
            mime_type="application/pdf",
            page_count=2,
            status=DocumentStatus.REVIEWING,
        )
        session.add(document)
        await session.flush()
        chinese = DocumentSection(
            tenant_id=home, document_id=document.id, ordinal=1, label="语文部分", is_question_section=True
        )
        math = DocumentSection(
            tenant_id=home, document_id=document.id, ordinal=2, label="数学部分", is_question_section=True
        )
        session.add_all([chinese, math])
        await session.flush()

        def _question(section: DocumentSection, number: str) -> Question:
            return Question(
                tenant_id=home,
                document_id=document.id,
                section_id=section.id,
                number=number,
                type=QuestionType.SINGLE,
                stem=f"题目 {number}",
                page_number=1,
                bbox={},
                status=QuestionStatus.PENDING,
                needs_human_review=True,
                confidence=0.9,
            )

        questions = {number: _question(chinese, number) for number in ("1", "2", "3", "4")}
        math_q = _question(math, "1")
        session.add_all([*questions.values(), math_q])
        await session.flush()
        material = QuestionMaterial(
            tenant_id=home,
            document_id=document.id,
            section_id=chinese.id,
            ordinal=1,
            content="王子猷居山阴……",
            page_number=1,
            regions=[
                {"pageNumber": 1, "bbox": {"x": 5.0, "y": 8.0, "width": 90.0, "height": 20.0}},
                {"bad": 1},
            ],
            origin=MaterialOrigin.LEADING,
        )
        session.add(material)
        await session.flush()
        questions["2"].material_id, questions["2"].material_order = material.id, 1
        questions["1"].material_id, questions["1"].material_order = material.id, 0
        await session.commit()
        return SeededMaterials(
            document_id=document.id,
            section_id=chinese.id,
            other_section_id=math.id,
            auto_material_id=material.id,
            questions={number: q.id for number, q in questions.items()},
            other_section_question=math_q.id,
        )


async def _review(client: AsyncClient, token: str, document_id: UUID) -> dict[str, Any]:
    response = await client.get(f"/documents/{document_id}/review", headers=_auth(token))
    assert response.status_code == 200, response.text
    return cast(dict[str, Any], response.json())


async def test_review_carries_materials_per_section_and_membership_per_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_materials: SeededMaterials,
) -> None:
    body = await _review(client, mint_token(sub=seeded_teacher.user.casdoor_id), seeded_materials.document_id)
    chinese = next(
        section for section in body["sections"] if section["id"] == str(seeded_materials.section_id)
    )
    (material,) = chinese["materials"]
    q = seeded_materials.questions
    assert material["questionIds"] == [str(q["1"]), str(q["2"])]
    assert material["origin"] == "leading"
    assert material["regions"] == [
        {"pageNumber": 1, "bbox": {"x": 5.0, "y": 8.0, "width": 90.0, "height": 20.0}}
    ]  # 坏的那一段被丢弃
    membership = {
        question["number"]: (question["materialId"], question["materialOrder"])
        for question in chinese["questions"]
    }
    assert membership["2"] == (str(seeded_materials.auto_material_id), 1)
    assert membership["3"] == (None, None)


async def test_create_patch_and_delete_a_material(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_materials: SeededMaterials,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    q = seeded_materials.questions
    base = f"/documents/{seeded_materials.document_id}/materials"

    created = await client.post(
        base,
        json={
            "sectionId": str(seeded_materials.section_id),
            "content": "《小王子》片段",
            "questionIds": [str(q["4"]), str(q["3"])],
        },
        headers=_auth(token),
    )
    assert created.status_code == 201, created.text
    material = created.json()
    assert (material["origin"], material["questionIds"], material["ordinal"]) == (
        "manual",
        [str(q["4"]), str(q["3"])],
        2,
    )

    # 把第 2 题（原本属于自动材料）改挂到这则材料上：一道题只属于一则材料。
    patched = await client.patch(
        f"{base}/{material['id']}",
        json={"content": "《小王子》节选", "questionIds": [str(q["2"]), str(q["3"]), str(q["4"])]},
        headers=_auth(token),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["content"] == "《小王子》节选"
    assert patched.json()["questionIds"] == [str(q["2"]), str(q["3"]), str(q["4"])]
    body = await _review(client, token, seeded_materials.document_id)
    chinese = next(
        section for section in body["sections"] if section["id"] == str(seeded_materials.section_id)
    )
    by_id = {m["id"]: m for m in chinese["materials"]}
    assert by_id[str(seeded_materials.auto_material_id)]["questionIds"] == [str(q["1"])]

    # 改动自动材料 → 来源变 manual（重新识别不再覆盖）。
    touched = await client.patch(
        f"{base}/{seeded_materials.auto_material_id}",
        json={"content": "王子猷雪夜访戴"},
        headers=_auth(token),
    )
    assert touched.status_code == 200 and touched.json()["origin"] == "manual"

    deleted = await client.delete(f"{base}/{material['id']}", headers=_auth(token))
    assert deleted.status_code == 204, deleted.text
    body = await _review(client, token, seeded_materials.document_id)
    chinese = next(
        section for section in body["sections"] if section["id"] == str(seeded_materials.section_id)
    )
    assert [m["id"] for m in chinese["materials"]] == [str(seeded_materials.auto_material_id)]
    members = {question["number"]: question["materialId"] for question in chinese["questions"]}
    assert members["3"] is None and members["4"] is None


async def test_members_must_come_from_the_same_section_and_cannot_be_emptied(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_materials: SeededMaterials,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    base = f"/documents/{seeded_materials.document_id}/materials"
    cross_section = await client.post(
        base,
        json={
            "sectionId": str(seeded_materials.section_id),
            "questionIds": [
                str(seeded_materials.questions["3"]),
                str(seeded_materials.other_section_question),
            ],
        },
        headers=_auth(token),
    )
    emptied = await client.patch(
        f"{base}/{seeded_materials.auto_material_id}", json={"questionIds": []}, headers=_auth(token)
    )
    unknown = await client.delete(f"{base}/{uuid4()}", headers=_auth(token))
    assert [cross_section.status_code, emptied.status_code, unknown.status_code] == [422, 422, 404]
    body = await _review(client, token, seeded_materials.document_id)
    chinese = next(
        section for section in body["sections"] if section["id"] == str(seeded_materials.section_id)
    )
    assert len(chinese["materials"]) == 1  # 422 时一行都没写
