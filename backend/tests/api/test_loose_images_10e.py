"""待绑定图片与答案区（docs/rebuild/10e §2.3/§三，决策 31~35）的 HTTP 面。

- 审核组合：``looseImages``（三种状态都在、候选题补节与题号、悬空候选丢弃）、``diagnostics`` 的
  ``pending_image``（带 ``looseImageId``）、``materials[*].assets``（带现场签发的 ``imageUrl``）、
  ``answerRegions`` 读 ``part = answer`` 行、``regions`` 只有题面框；
- ``bind``：绑到题（从页图裁剪、建 ``role = question`` 的题图）/ 绑成材料的图（建 ``material_assets``、
  材料转 ``manual``）；``questionId``/``materialId`` 二选一（422）；非 ``pending`` 409；跨租户 / 跨文档 404；
- ``ignore`` / ``unbind``：状态机与删掉建出的那张图；
- 入库门槛：有 ``pending`` 时 approve 409（``failureCode = pending_images``、``pendingImageIds``），
  全部处理后放行；
- ``PUT /questions/{id}/regions`` 的 ``part``：只整段替换这个 part。

断言打库（``session_factory`` 直查）——"建了图 / 删了图 / 没动题面框"只有行状态能证明。内存 SQLite 没开
``PRAGMA foreign_keys``，级联删除观察不到，本文件不断言任何级联结果（那部分在 tests/integration）。
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any, NamedTuple, cast
from uuid import UUID, uuid4

import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AssetRole,
    DocumentStatus,
    ExtractionRunStatus,
    LooseImageReason,
    LooseImageStatus,
    MaterialOrigin,
    QuestionStatus,
    QuestionType,
    RegionPart,
    RegionSource,
)
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionRegion,
)
from jianti_adapters.db.models.ingestion import Document, DocumentImage, DocumentSection, ExtractionRun, Page
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.main import app
from jianti_api.routers import questions as questions_router
from jianti_domains.ingestion.ports import CropResult, PercentBox
from jianti_domains.storage_keys import Bucket, crop_key
from tests.api.conftest import MintTokenFn, SeededTeacher

_LOOSE_BOX = {"x": 15.0, "y": 46.4, "width": 69.0, "height": 4.5}
_PAGE_BYTES = b"\xff\xd8\xff\xe0-page-12"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


class _RecordingCropper:
    """记录 ``crop()`` 入参的 ``ImageCropPort`` 替身——断言裁的是这一页的字节 + 这张图的框。"""

    def __init__(self) -> None:
        self.calls: list[tuple[bytes, PercentBox]] = []

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        self.calls.append((page_image, box))
        return CropResult(data=b"\xff\xd8cropped", content_type="image/jpeg", width=640, height=42)


@pytest_asyncio.fixture(loop_scope="session")
async def recording_cropper() -> AsyncIterator[_RecordingCropper]:
    cropper = _RecordingCropper()
    app.dependency_overrides[questions_router.cropper] = lambda: cropper
    try:
        yield cropper
    finally:
        app.dependency_overrides.pop(questions_router.cropper, None)


class Seeded(NamedTuple):
    document_id: UUID
    section_id: UUID
    page_id: UUID
    page_key: str
    questions: dict[str, UUID]
    material_id: UUID
    pending: UUID  # 候选：下一题 11（推荐）、上一题 10、一个悬空的候选
    pending_other: UUID  # 纯试卷里下一题带提示词的那种，没有候选
    ignored: UUID
    other_document_id: UUID  # 同租户另一份卷
    other_document_image: UUID  # 同租户另一份卷里的待绑定图片
    foreign_document_id: UUID  # 他租户
    foreign_image: UUID


@pytest_asyncio.fixture(loop_scope="session")
async def seeded(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
) -> Seeded:
    home, foreign = seeded_teacher.home_tenant.id, seeded_teacher.other_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="2021答案",
            mime_type="application/pdf",
            page_count=1,
            status=DocumentStatus.REVIEWING,
        )
        other_document = Document(
            tenant_id=home,
            created_by=seeded_teacher.user.id,
            name="另一份卷",
            mime_type="application/pdf",
            page_count=1,
        )
        foreign_document = Document(
            tenant_id=foreign, name="他校卷", mime_type="application/pdf", page_count=1
        )
        session.add_all([document, other_document, foreign_document])
        await session.flush()
        section = DocumentSection(tenant_id=home, document_id=document.id, ordinal=1, label="语文部分")
        other_section = DocumentSection(tenant_id=home, document_id=other_document.id, ordinal=1, label="一")
        session.add_all([section, other_section])
        await session.flush()
        page_key = f"documents/{document.id}/pages/0001-{'a' * 64}.jpg"
        page = Page(
            tenant_id=home,
            document_id=document.id,
            page_number=1,
            storage_key=page_key,
            width=800,
            height=1200,
        )
        other_page = Page(
            tenant_id=home,
            document_id=other_document.id,
            page_number=1,
            storage_key=f"documents/{other_document.id}/pages/0001-{'b' * 64}.jpg",
            width=800,
            height=1200,
        )
        session.add_all([page, other_page])
        session.add(
            ExtractionRun(
                tenant_id=home,
                document_id=document.id,
                page_number=1,
                provider="openai",
                model="gpt-test",
                status=ExtractionRunStatus.COMPLETE,
            )
        )

        def _question(number: str) -> Question:
            return Question(
                tenant_id=home,
                document_id=document.id,
                section_id=section.id,
                number=number,
                type=QuestionType.SINGLE,
                stem=f"第 {number} 题",
                page_number=1,
                bbox={"x": 5.0, "y": 10.0, "width": 90.0, "height": 10.0},
                status=QuestionStatus.PENDING,
                needs_human_review=True,
            )

        questions = {number: _question(number) for number in ("10", "11", "12")}
        other_question = Question(
            tenant_id=home,
            document_id=other_document.id,
            section_id=other_section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="别的卷的题",
            page_number=1,
            bbox={},
        )
        session.add_all([*questions.values(), other_question])
        await session.flush()
        material = QuestionMaterial(
            tenant_id=home,
            document_id=document.id,
            section_id=section.id,
            ordinal=1,
            content="文言短文",
            page_number=1,
            regions=[],
            origin=MaterialOrigin.BETWEEN,
        )
        session.add(material)
        await session.flush()
        questions["11"].material_id, questions["11"].material_order = material.id, 0
        questions["12"].material_id, questions["12"].material_order = material.id, 1

        def _image(document_id: UUID, tenant_id: UUID, key: str, **overrides: Any) -> DocumentImage:
            fields: dict[str, Any] = {
                "tenant_id": tenant_id,
                "document_id": document_id,
                "page_number": 1,
                "image_key": key,
                "bbox": dict(_LOOSE_BOX),
                "reason": LooseImageReason.AFTER_ANSWER,
                "candidates": [],
                "status": LooseImageStatus.PENDING,
            }
            fields.update(overrides)
            return DocumentImage(**fields)

        pending = _image(
            document.id,
            home,
            "img_p0_1",
            page_id=page.id,
            candidates=[
                {"questionId": str(questions["11"].id), "relation": "after", "suggested": True},
                {"questionId": str(questions["10"].id), "relation": "before", "suggested": False},
                {"questionId": str(uuid4()), "relation": "after", "suggested": False},  # 悬空：读时丢弃
                {"questionId": "not-a-uuid", "relation": "after"},
            ],
        )
        pending_other = _image(
            document.id,
            home,
            "img_p0_2",
            bbox={**_LOOSE_BOX, "y": 70.0},
            reason=LooseImageReason.CUED_NEXT_STEM,
        )
        ignored = _image(
            document.id, home, "img_p0_3", bbox={**_LOOSE_BOX, "y": 5.0}, status=LooseImageStatus.IGNORED
        )
        other_document_image = _image(other_document.id, home, "img_x")
        foreign_image = _image(foreign_document.id, foreign, "img_y")
        session.add_all([pending, pending_other, ignored, other_document_image, foreign_image])
        await session.commit()
        seeded = Seeded(
            document_id=document.id,
            section_id=section.id,
            page_id=page.id,
            page_key=page_key,
            questions={number: question.id for number, question in questions.items()},
            material_id=material.id,
            pending=pending.id,
            pending_other=pending_other.id,
            ignored=ignored.id,
            other_document_id=other_document.id,
            other_document_image=other_document_image.id,
            foreign_document_id=foreign_document.id,
            foreign_image=foreign_image.id,
        )
    await memory_storage.put_bytes(page_key, _PAGE_BYTES, bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    return seeded


def _token(mint_token: MintTokenFn, seeded_teacher: SeededTeacher) -> str:
    return mint_token(sub=seeded_teacher.user.casdoor_id)


async def _review(client: AsyncClient, token: str, document_id: UUID) -> dict[str, Any]:
    response = await client.get(f"/documents/{document_id}/review", headers=_auth(token))
    assert response.status_code == 200, response.text
    return cast(dict[str, Any], response.json())


def _loose_url(seeded: Seeded, image_id: UUID, action: str, *, document_id: UUID | None = None) -> str:
    return f"/documents/{document_id or seeded.document_id}/loose-images/{image_id}/{action}"


def _question_out(body: dict[str, Any], question_id: UUID) -> dict[str, Any]:
    return next(
        question
        for section in body["sections"]
        for question in section["questions"]
        if question["id"] == str(question_id)
    )


# ── 审核组合 ─────────────────────────────────────────────────────────


async def test_review_lists_loose_images_with_resolved_candidates_and_pending_diagnostics(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded: Seeded
) -> None:
    body = await _review(client, _token(mint_token, seeded_teacher), seeded.document_id)

    # 三种状态都返回，页内按上沿排：ignored(y=5) → pending(y=46.4) → pending_other(y=70)。
    assert [(image["id"], image["status"]) for image in body["looseImages"]] == [
        (str(seeded.ignored), "ignored"),
        (str(seeded.pending), "pending"),
        (str(seeded.pending_other), "pending"),
    ]
    pending = body["looseImages"][1]
    assert pending == {
        "id": str(seeded.pending),
        "pageNumber": 1,
        "bbox": _LOOSE_BOX,
        "status": "pending",
        "reason": "after_answer",
        "candidates": [
            {
                "questionId": str(seeded.questions["11"]),
                "sectionId": str(seeded.section_id),
                "number": "11",
                "relation": "after",
                "suggested": True,
            },
            {
                "questionId": str(seeded.questions["10"]),
                "sectionId": str(seeded.section_id),
                "number": "10",
                "relation": "before",
                "suggested": False,
            },
        ],
        "boundQuestionId": None,
        "boundMaterialId": None,
        "boundAssetId": None,
    }
    pending_diagnostics = [
        (d["looseImageId"], d["pageNumber"], d["y"])
        for d in body["diagnostics"]
        if d["kind"] == "pending_image"
    ]
    assert pending_diagnostics == [(str(seeded.pending), 1, 46.4), (str(seeded.pending_other), 1, 70.0)]
    assert all(d["looseImageId"] is None for d in body["diagnostics"] if d["kind"] != "pending_image")
    assert body["reviewReady"] is False
    assert body["integrityFailure"] == {"code": "pending_images", "numbers": [1, 1]}
    (section,) = body["sections"]
    (material,) = section["materials"]
    assert material["assets"] == []


async def test_review_regions_split_by_part_and_answer_regions_come_from_rows(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        for part, y, source in (
            (RegionPart.QUESTION, 10.0, RegionSource.AUTO_TEXT),
            (RegionPart.ANSWER, 30.0, RegionSource.AUTO_TEXT),
        ):
            session.add(
                QuestionRegion(
                    tenant_id=home,
                    question_id=seeded.questions["10"],
                    page_id=seeded.page_id,
                    page_number=1,
                    bbox={"x": 5.0, "y": y, "width": 90.0, "height": 10.0},
                    source=source,
                    part=part,
                )
            )
        await session.commit()

    body = await _review(client, _token(mint_token, seeded_teacher), seeded.document_id)
    q10 = _question_out(body, seeded.questions["10"])
    assert [(r["part"], r["bbox"]["y"]) for r in q10["regions"]] == [("question", 10.0)]
    assert q10["answerRegions"] == [
        {"pageNumber": 1, "bbox": {"x": 5.0, "y": 30.0, "width": 90.0, "height": 10.0}, "source": "auto_text"}
    ]


# ── bind ─────────────────────────────────────────────────────────────


async def test_binding_to_a_question_crops_the_page_and_creates_a_question_image(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    q11 = seeded.questions["11"]
    response = await client.post(
        _loose_url(seeded, seeded.pending, "bind"), json={"questionId": str(q11)}, headers=_auth(token)
    )
    assert response.status_code == 200, response.text
    out = response.json()
    assert (out["status"], out["boundQuestionId"], out["boundMaterialId"]) == ("bound", str(q11), None)
    asset_id = UUID(out["boundAssetId"])

    assert recording_cropper.calls == [(_PAGE_BYTES, PercentBox(**_LOOSE_BOX))]
    async with session_factory() as session:
        asset = await session.get(QuestionAsset, asset_id)
        image = await session.get(DocumentImage, seeded.pending)
    assert asset is not None and image is not None
    assert (asset.question_id, asset.role, asset.label, asset.page_id) == (
        q11,
        AssetRole.QUESTION,
        "题图",
        seeded.page_id,
    )
    assert (asset.native_width, asset.native_height, asset.bbox) == (640, 42, _LOOSE_BOX)
    assert asset.crop_key == crop_key(seeded.document_id, q11, asset_id)
    assert memory_storage.raw_objects()[(Bucket.DOCUMENTS, asset.crop_key)] == b"\xff\xd8cropped"
    assert (image.decided_by, image.decided_at is not None) == (seeded_teacher.user.id, True)

    body = await _review(client, token, seeded.document_id)
    assert [a["id"] for a in _question_out(body, q11)["assets"]] == [str(asset_id)]
    # 再绑一次同一张：已经 bound → 409，不再建第二张图。
    again = await client.post(
        _loose_url(seeded, seeded.pending, "bind"), json={"questionId": str(q11)}, headers=_auth(token)
    )
    assert again.status_code == 409, again.text
    assert (again.json()["code"], again.json()["extra"]["status"]) == ("loose_image_status_conflict", "bound")
    assert len(recording_cropper.calls) == 1


async def test_binding_to_a_material_creates_a_material_image_and_locks_the_material(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    response = await client.post(
        _loose_url(seeded, seeded.pending, "bind"),
        json={"materialId": str(seeded.material_id)},
        headers=_auth(token),
    )
    assert response.status_code == 200, response.text
    out = response.json()
    assert (out["status"], out["boundQuestionId"], out["boundMaterialId"]) == (
        "bound",
        None,
        str(seeded.material_id),
    )
    async with session_factory() as session:
        asset = await session.get(MaterialAsset, UUID(out["boundAssetId"]))
        material = await session.get(QuestionMaterial, seeded.material_id)
    assert asset is not None and material is not None
    assert (asset.material_id, asset.page_number, asset.bbox, asset.position) == (
        seeded.material_id,
        1,
        _LOOSE_BOX,
        0,
    )
    assert asset.storage_key == crop_key(seeded.document_id, seeded.material_id, asset.id)
    # 教师动过的材料 → manual，重新识别不再整体替换它（绑上去的图才不会随自动材料一起被删）。
    assert material.origin is MaterialOrigin.MANUAL

    body = await _review(client, token, seeded.document_id)
    ((material_out,),) = [section["materials"] for section in body["sections"]]
    (asset_out,) = material_out["assets"]
    assert (asset_out["id"], asset_out["pageNumber"], asset_out["bbox"]) == (str(asset.id), 1, _LOOSE_BOX)
    assert asset_out["imageUrl"]
    # 第 10 题不再有这张图——材料的图不复制到小题上。
    assert _question_out(body, seeded.questions["10"])["assets"] == []


async def test_bind_requires_exactly_one_target(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher, seeded: Seeded
) -> None:
    token = _token(mint_token, seeded_teacher)
    both = {"questionId": str(seeded.questions["11"]), "materialId": str(seeded.material_id)}
    for payload in (both, {}):
        response = await client.post(
            _loose_url(seeded, seeded.pending, "bind"), json=payload, headers=_auth(token)
        )
        assert response.status_code == 422, response.text


async def test_bind_ignored_image_is_a_conflict(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
) -> None:
    response = await client.post(
        _loose_url(seeded, seeded.ignored, "bind"),
        json={"questionId": str(seeded.questions["11"])},
        headers=_auth(_token(mint_token, seeded_teacher)),
    )
    assert response.status_code == 409, response.text
    assert response.json()["extra"] == {"status": "ignored"}
    assert recording_cropper.calls == []


async def test_bind_targets_and_images_outside_this_document_are_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    async with session_factory() as session:
        foreign_question = (
            await session.execute(select(Question.id).where(Question.document_id == seeded.other_document_id))
        ).scalar_one()
    q11 = {"questionId": str(seeded.questions["11"])}
    cases = [
        # 他租户的文档 + 它自己的图：文档这一步就 404。
        (_loose_url(seeded, seeded.foreign_image, "bind", document_id=seeded.foreign_document_id), q11),
        # 本租户、但图属于另一份卷。
        (_loose_url(seeded, seeded.other_document_image, "bind"), q11),
        # 不存在的图。
        (_loose_url(seeded, uuid4(), "bind"), q11),
        # 题 / 材料不在这份文档里。
        (_loose_url(seeded, seeded.pending, "bind"), {"questionId": str(foreign_question)}),
        (_loose_url(seeded, seeded.pending, "bind"), {"materialId": str(uuid4())}),
    ]
    for url, payload in cases:
        response = await client.post(url, json=payload, headers=_auth(token))
        assert response.status_code == 404, (url, payload, response.text)
    for action in ("ignore", "unbind"):
        foreign_url = _loose_url(seeded, seeded.foreign_image, action, document_id=seeded.foreign_document_id)
        assert (await client.post(foreign_url, headers=_auth(token))).status_code == 404
    assert recording_cropper.calls == []
    async with session_factory() as session:
        image = await session.get(DocumentImage, seeded.pending)
    assert image is not None and image.status is LooseImageStatus.PENDING


# ── ignore / unbind ──────────────────────────────────────────────────


async def test_ignore_and_unbind_move_through_the_states_and_unbind_deletes_the_created_image(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    headers = _auth(token)

    ignored = await client.post(_loose_url(seeded, seeded.pending, "ignore"), headers=headers)
    assert ignored.status_code == 200 and ignored.json()["status"] == "ignored"
    assert (
        await client.post(_loose_url(seeded, seeded.pending, "ignore"), headers=headers)
    ).status_code == 409

    restored = await client.post(_loose_url(seeded, seeded.pending, "unbind"), headers=headers)
    assert restored.status_code == 200 and restored.json()["status"] == "pending"
    assert (
        await client.post(_loose_url(seeded, seeded.pending, "unbind"), headers=headers)
    ).status_code == 409

    for target in ({"questionId": str(seeded.questions["12"])}, {"materialId": str(seeded.material_id)}):
        bound = await client.post(_loose_url(seeded, seeded.pending, "bind"), json=target, headers=headers)
        assert bound.status_code == 200, bound.text
        asset_id = UUID(bound.json()["boundAssetId"])
        unbound = await client.post(_loose_url(seeded, seeded.pending, "unbind"), headers=headers)
        assert unbound.status_code == 200, unbound.text
        assert {
            key: unbound.json()[key]
            for key in ("status", "boundQuestionId", "boundMaterialId", "boundAssetId")
        } == {
            "status": "pending",
            "boundQuestionId": None,
            "boundMaterialId": None,
            "boundAssetId": None,
        }
        async with session_factory() as session:
            assert await session.get(QuestionAsset, asset_id) is None
            assert await session.get(MaterialAsset, asset_id) is None
            image = await session.get(DocumentImage, seeded.pending)
        assert image is not None and (image.decided_by, image.decided_at) == (None, None)


async def test_deleting_the_bound_question_image_or_the_material_returns_the_image_to_pending(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    headers = _auth(_token(mint_token, seeded_teacher))
    q12 = seeded.questions["12"]
    bound = await client.post(
        _loose_url(seeded, seeded.pending, "bind"), json={"questionId": str(q12)}, headers=headers
    )
    asset_id = bound.json()["boundAssetId"]
    deleted = await client.delete(f"/questions/{q12}/assets/{asset_id}", headers=headers)
    assert deleted.status_code == 204, deleted.text
    async with session_factory() as session:
        image = await session.get(DocumentImage, seeded.pending)
    assert image is not None and (image.status, image.bound_question_id) == (LooseImageStatus.PENDING, None)

    bound = await client.post(
        _loose_url(seeded, seeded.pending, "bind"),
        json={"materialId": str(seeded.material_id)},
        headers=headers,
    )
    assert bound.status_code == 200, bound.text
    split = await client.delete(
        f"/documents/{seeded.document_id}/materials/{seeded.material_id}", headers=headers
    )
    assert split.status_code == 204, split.text
    async with session_factory() as session:
        session.expire_all()
        image = await session.get(DocumentImage, seeded.pending)
    assert image is not None and (image.status, image.bound_material_id) == (LooseImageStatus.PENDING, None)


# ── 入库门槛 ─────────────────────────────────────────────────────────


async def test_approve_is_blocked_by_pending_images_until_they_are_handled(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
) -> None:
    headers = _auth(_token(mint_token, seeded_teacher))
    blocked = await client.post(f"/documents/{seeded.document_id}/approve", headers=headers)
    assert blocked.status_code == 409, blocked.text
    body = blocked.json()
    assert body["code"] == "review_not_ready"
    assert body["extra"]["failureCode"] == "pending_images"
    assert sorted(body["extra"]["pendingImageIds"]) == sorted(
        [str(seeded.pending), str(seeded.pending_other)]
    )
    assert (body["extra"]["missingPageNumbers"], body["extra"]["invalidNumbers"]) == ([], [])
    assert body["detail"] == "还有 2 张图片没有绑定（第 1 页），请绑定或忽略后重试"

    assert (
        await client.post(_loose_url(seeded, seeded.pending_other, "ignore"), headers=headers)
    ).status_code == 200
    still = await client.post(f"/documents/{seeded.document_id}/approve", headers=headers)
    assert still.status_code == 409 and still.json()["extra"]["pendingImageIds"] == [str(seeded.pending)]

    bound = await client.post(
        _loose_url(seeded, seeded.pending, "bind"),
        json={"questionId": str(seeded.questions["11"])},
        headers=headers,
    )
    assert bound.status_code == 200, bound.text
    approved = await client.post(f"/documents/{seeded.document_id}/approve", headers=headers)
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "complete"


# ── PUT /questions/{id}/regions 的 part ─────────────────────────────


async def _regions(
    session_factory: async_sessionmaker[AsyncSession], question_id: UUID
) -> list[tuple[RegionPart, RegionSource, float]]:
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(QuestionRegion)
                .where(QuestionRegion.question_id == question_id)
                .order_by(QuestionRegion.part, QuestionRegion.position)
            )
        ).scalars()
        return [(row.part, row.source, float(row.bbox["y"])) for row in rows]


async def test_put_regions_replaces_only_the_requested_part(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    home = seeded_teacher.home_tenant.id
    q10, q11 = seeded.questions["10"], seeded.questions["11"]
    async with session_factory() as session:
        for question_id, part, y in (
            (q10, RegionPart.QUESTION, 10.0),
            (q10, RegionPart.ANSWER, 30.0),
            (q11, RegionPart.ANSWER, 60.0),
        ):
            session.add(
                QuestionRegion(
                    tenant_id=home,
                    question_id=question_id,
                    page_id=seeded.page_id,
                    page_number=1,
                    bbox={"x": 5.0, "y": y, "width": 90.0, "height": 10.0},
                    source=RegionSource.AUTO_TEXT,
                    part=part,
                )
            )
        await session.commit()
    headers = _auth(_token(mint_token, seeded_teacher))
    url = f"/questions/{q10}/regions"
    dragged = {"pageNumber": 1, "bbox": {"x": 5.0, "y": 33.0, "width": 80.0, "height": 12.0}}

    response = await client.put(url, json={"part": "answer", "regions": [dragged]}, headers=headers)
    assert response.status_code == 200, response.text
    out = response.json()
    assert out["part"] == "answer"
    assert [(r["part"], r["source"], r["bbox"]["y"]) for r in out["regions"]] == [("answer", "manual", 33.0)]
    assert await _regions(session_factory, q10) == [
        (RegionPart.ANSWER, RegionSource.MANUAL, 33.0),
        (RegionPart.QUESTION, RegionSource.AUTO_TEXT, 10.0),
    ]
    async with session_factory() as session:
        question = await session.get(Question, q10)
    assert question is not None and question.bbox["y"] == 10.0  # 答案区从不是主框

    # 缺省 part = question：只换题面框，答案区不动；主框跟着题面的首个框。
    moved = {"pageNumber": 1, "bbox": {"x": 5.0, "y": 12.0, "width": 90.0, "height": 9.0}}
    response = await client.put(url, json={"regions": [moved]}, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["part"] == "question"
    assert await _regions(session_factory, q10) == [
        (RegionPart.ANSWER, RegionSource.MANUAL, 33.0),
        (RegionPart.QUESTION, RegionSource.MANUAL, 12.0),
    ]

    # part = answer 的空列表：删掉答案区。文档里还有管道写的答案区（第 11 题）→ 不回退到变体载荷，
    # 删了就是删了。
    response = await client.put(url, json={"part": "answer", "regions": []}, headers=headers)
    assert response.status_code == 200 and response.json()["regions"] == []
    assert await _regions(session_factory, q10) == [(RegionPart.QUESTION, RegionSource.MANUAL, 12.0)]
    body = await _review(client, _token(mint_token, seeded_teacher), seeded.document_id)
    assert _question_out(body, q10)["answerRegions"] == []

    bad = await client.put(url, json={"part": "footer", "regions": []}, headers=headers)
    assert bad.status_code == 422, bad.text


# ── 一图多题与改绑（§8.1，决策 37）─────────────────────────────────


async def _materials(
    session_factory: async_sessionmaker[AsyncSession], document_id: UUID
) -> dict[UUID, QuestionMaterial]:
    async with session_factory() as session:
        rows = (
            await session.execute(select(QuestionMaterial).where(QuestionMaterial.document_id == document_id))
        ).scalars()
        return {row.id: row for row in rows}


async def _membership(
    session_factory: async_sessionmaker[AsyncSession], seeded: Seeded
) -> dict[str, tuple[UUID | None, int | None]]:
    """题号 → (material_id, material_order)。"""
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(Question.number, Question.material_id, Question.material_order).where(
                    Question.document_id == seeded.document_id
                )
            )
        ).all()
    return {row.number: (row.material_id, row.material_order) for row in rows}


async def _bind(
    client: AsyncClient,
    token: str,
    seeded: Seeded,
    image_id: UUID,
    payload: dict[str, Any],
    *,
    action: str = "bind",
) -> dict[str, Any]:
    response = await client.post(_loose_url(seeded, image_id, action), json=payload, headers=_auth(token))
    assert response.status_code == 200, response.text
    return cast(dict[str, Any], response.json())


def _ids(seeded: Seeded, *numbers: str) -> dict[str, Any]:
    return {"questionIds": [str(seeded.questions[number]) for number in numbers]}


async def _add_bare_material(
    session_factory: async_sessionmaker[AsyncSession], seeded: Seeded, home: UUID, *members: str
) -> UUID:
    """一则只有成员、没有正文 / 框 / 图的人工材料（成员从原来的材料里摘过来）。"""
    async with session_factory() as session:
        material = QuestionMaterial(
            tenant_id=home,
            document_id=seeded.document_id,
            section_id=seeded.section_id,
            ordinal=5,
            content="",
            page_number=1,
            regions=[],
            origin=MaterialOrigin.MANUAL,
        )
        session.add(material)
        await session.flush()
        for order, number in enumerate(members):
            question = await session.get(Question, seeded.questions[number])
            assert question is not None
            question.material_id, question.material_order = material.id, order
        await session.commit()
        return material.id


async def test_bind_with_one_question_id_is_the_same_as_question_id(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    out = await _bind(client, _token(mint_token, seeded_teacher), seeded, seeded.pending, _ids(seeded, "11"))
    q11 = seeded.questions["11"]
    assert (out["status"], out["boundQuestionId"], out["boundMaterialId"]) == ("bound", str(q11), None)
    async with session_factory() as session:
        asset = await session.get(QuestionAsset, UUID(out["boundAssetId"]))
    assert asset is not None and (asset.question_id, asset.role) == (q11, AssetRole.QUESTION)
    assert len(recording_cropper.calls) == 1
    # 第 11 题本来在材料里——勾 1 题只建题图，不动材料。
    assert (await _membership(session_factory, seeded))["11"] == (seeded.material_id, 0)


async def test_bind_with_several_question_ids_creates_a_manual_material_for_them(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    memory_storage: InMemoryStorage,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    # 第 10 题是普通题、第 12 题在「文言短文」里 → 不都在同一则材料里 → 新建，成员按题号顺序。
    out = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "12", "10"))
    assert (out["status"], out["boundQuestionId"]) == ("bound", None)
    new_id = UUID(out["boundMaterialId"])
    assert new_id != seeded.material_id
    materials = await _materials(session_factory, seeded.document_id)
    new = materials[new_id]
    assert (new.origin, new.content, new.regions, new.page_number, new.section_id, new.ordinal) == (
        MaterialOrigin.MANUAL,
        "",
        [],
        1,
        seeded.section_id,
        2,
    )
    membership = await _membership(session_factory, seeded)
    assert (membership["10"], membership["12"]) == ((new_id, 0), (new_id, 1))
    # 原来的材料还有正文、还剩第 11 题——保留。
    assert seeded.material_id in materials and membership["11"] == (seeded.material_id, 0)

    async with session_factory() as session:
        asset = await session.get(MaterialAsset, UUID(out["boundAssetId"]))
    assert asset is not None and (asset.material_id, asset.bbox) == (new_id, _LOOSE_BOX)
    assert asset.storage_key == crop_key(seeded.document_id, new_id, asset.id)
    assert memory_storage.raw_objects()[(Bucket.DOCUMENTS, asset.storage_key)] == b"\xff\xd8cropped"
    assert len(recording_cropper.calls) == 1

    body = await _review(client, token, seeded.document_id)
    (section,) = body["sections"]
    new_out = next(material for material in section["materials"] if material["id"] == str(new_id))
    assert new_out["questionIds"] == [str(seeded.questions["10"]), str(seeded.questions["12"])]
    assert [a["id"] for a in new_out["assets"]] == [out["boundAssetId"]]


async def test_moving_members_deletes_materials_left_empty_and_bare(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    bare = await _add_bare_material(session_factory, seeded, seeded_teacher.home_tenant.id, "10")
    out = await _bind(
        client, _token(mint_token, seeded_teacher), seeded, seeded.pending, _ids(seeded, "10", "11", "12")
    )
    new_id = UUID(out["boundMaterialId"])
    materials = await _materials(session_factory, seeded.document_id)
    # 空壳（没正文、没框、没图）被移空 → 删；「文言短文」也被移空了，但有正文 → 保留（没有成员）。
    assert set(materials) == {seeded.material_id, new_id}
    assert bare not in materials
    membership = await _membership(session_factory, seeded)
    assert [membership[n] for n in ("10", "11", "12")] == [(new_id, 0), (new_id, 1), (new_id, 2)]


async def test_bind_with_question_ids_all_in_one_material_reuses_it(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    out = await _bind(
        client, _token(mint_token, seeded_teacher), seeded, seeded.pending, _ids(seeded, "12", "11")
    )
    assert (out["boundQuestionId"], out["boundMaterialId"]) == (None, str(seeded.material_id))
    materials = await _materials(session_factory, seeded.document_id)
    assert list(materials) == [seeded.material_id]  # 没有新建材料
    assert materials[seeded.material_id].origin is MaterialOrigin.MANUAL
    membership = await _membership(session_factory, seeded)
    assert (membership["11"], membership["12"]) == ((seeded.material_id, 0), (seeded.material_id, 1))
    async with session_factory() as session:
        asset = await session.get(MaterialAsset, UUID(out["boundAssetId"]))
    assert asset is not None and asset.material_id == seeded.material_id


async def test_bind_question_ids_must_be_distinct_questions_of_one_section(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    home = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        math = DocumentSection(tenant_id=home, document_id=seeded.document_id, ordinal=2, label="数学部分")
        session.add(math)
        await session.flush()
        math_q = Question(
            tenant_id=home,
            document_id=seeded.document_id,
            section_id=math.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="数学第 1 题",
            page_number=1,
            bbox={},
        )
        session.add(math_q)
        await session.commit()
        foreign_question = (
            await session.execute(select(Question.id).where(Question.document_id == seeded.other_document_id))
        ).scalar_one()
    headers = _auth(_token(mint_token, seeded_teacher))
    q10, q11 = str(seeded.questions["10"]), str(seeded.questions["11"])
    bind_url = _loose_url(seeded, seeded.pending, "bind")

    cross = await client.post(bind_url, json={"questionIds": [q10, str(math_q.id)]}, headers=headers)
    assert cross.status_code == 422, cross.text
    assert cross.json()["code"] == "validation_failed"
    assert cross.json()["extra"]["sectionIds"] == sorted([str(seeded.section_id), str(math.id)])
    for foreign in (foreign_question, uuid4()):  # 别的卷的题 / 不存在的题
        missing = await client.post(bind_url, json={"questionIds": [q10, str(foreign)]}, headers=headers)
        assert missing.status_code == 422, missing.text
        assert (missing.json()["code"], missing.json()["extra"]["questionIds"]) == (
            "validation_failed",
            [str(foreign)],
        )
    malformed: list[dict[str, Any]] = [
        {"questionIds": [q10, q10]},  # 重复
        {"questionIds": []},  # 空列表
        {"questionIds": [str(uuid4()) for _ in range(51)]},  # 超过 50
        {"questionIds": [q10], "questionId": q11},  # 给了两个目标
        {"questionIds": [q10], "materialId": str(seeded.material_id)},
    ]
    for payload in malformed:
        response = await client.post(bind_url, json=payload, headers=headers)
        assert response.status_code == 422, (payload, response.text)
        # rebind 用同一个请求模型：形状不对在状态检查之前就 422。
        response = await client.post(
            _loose_url(seeded, seeded.pending, "rebind"), json=payload, headers=headers
        )
        assert response.status_code == 422, (payload, response.text)

    assert recording_cropper.calls == []
    async with session_factory() as session:
        image = await session.get(DocumentImage, seeded.pending)
    assert image is not None and image.status is LooseImageStatus.PENDING
    assert list(await _materials(session_factory, seeded.document_id)) == [seeded.material_id]


async def test_rebind_from_a_question_to_a_new_material(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    first = await _bind(client, token, seeded, seeded.pending, {"questionId": str(seeded.questions["10"])})
    out = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "10", "11"), action="rebind")
    assert (out["status"], out["boundQuestionId"]) == ("bound", None)
    new_id = UUID(out["boundMaterialId"])
    assert out["boundAssetId"] != first["boundAssetId"]
    async with session_factory() as session:
        assert await session.get(QuestionAsset, UUID(first["boundAssetId"])) is None
        asset = await session.get(MaterialAsset, UUID(out["boundAssetId"]))
        image = await session.get(DocumentImage, seeded.pending)
    assert asset is not None and asset.material_id == new_id
    assert image is not None
    assert (image.status, image.decided_by, image.decided_at is not None) == (
        LooseImageStatus.BOUND,
        seeded_teacher.user.id,
        True,
    )
    membership = await _membership(session_factory, seeded)
    assert (membership["10"], membership["11"], membership["12"]) == (
        (new_id, 0),
        (new_id, 1),
        (seeded.material_id, 1),
    )
    assert len(recording_cropper.calls) == 2  # 每次绑定裁一次


async def test_rebind_from_an_image_only_material_to_a_question_dissolves_the_material(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """§8.3：绑成第 10、11 题的共用材料后改绑为只绑第 11 题——原来的空材料被清理，图成为第 11 题的题图。"""
    token = _token(mint_token, seeded_teacher)
    first = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "10", "11"))
    temporary = UUID(first["boundMaterialId"])
    q11 = seeded.questions["11"]
    out = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "11"), action="rebind")
    assert (out["boundQuestionId"], out["boundMaterialId"]) == (str(q11), None)
    async with session_factory() as session:
        assert await session.get(MaterialAsset, UUID(first["boundAssetId"])) is None
        asset = await session.get(QuestionAsset, UUID(out["boundAssetId"]))
    assert asset is not None and (asset.question_id, asset.role) == (q11, AssetRole.QUESTION)
    assert temporary not in await _materials(session_factory, seeded.document_id)
    membership = await _membership(session_factory, seeded)
    # 小题回到普通题（第 11 题不会自己回到它最早所在的「文言短文」）。
    assert (membership["10"], membership["11"]) == ((None, None), (None, None))
    assert membership["12"] == (seeded.material_id, 1)
    assert len(recording_cropper.calls) == 2


async def test_rebind_a_narrower_selection_reshapes_an_image_only_material(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    first = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "10", "11", "12"))
    wide = UUID(first["boundMaterialId"])
    # 所选题都在 wide 里，但 wide 只为这张图存在——少勾一题就是换成员：wide 拆掉、新建 {11, 12}。
    out = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "11", "12"), action="rebind")
    narrow = UUID(out["boundMaterialId"])
    assert narrow != wide
    materials = await _materials(session_factory, seeded.document_id)
    assert wide not in materials and narrow in materials
    membership = await _membership(session_factory, seeded)
    assert [membership[n] for n in ("10", "11", "12")] == [(None, None), (narrow, 0), (narrow, 1)]
    assert len(recording_cropper.calls) == 2


async def test_rebind_to_the_same_target_returns_the_image_unchanged(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    q10 = {"questionId": str(seeded.questions["10"])}
    on_material = {"materialId": str(seeded.material_id)}
    on_question = await _bind(client, token, seeded, seeded.pending, q10)
    material_bound = await _bind(client, token, seeded, seeded.pending_other, on_material)
    assert len(recording_cropper.calls) == 2
    for image_id, before, payload in (
        (seeded.pending, on_question, q10),
        (seeded.pending, on_question, _ids(seeded, "10")),
        (seeded.pending_other, material_bound, on_material),
        (seeded.pending_other, material_bound, _ids(seeded, "12", "11")),  # 正好是材料的全部成员
    ):
        after = await _bind(client, token, seeded, image_id, payload, action="rebind")
        assert after == before, payload
    assert len(recording_cropper.calls) == 2  # 一次都没再裁
    async with session_factory() as session:
        assert await session.get(QuestionAsset, UUID(on_question["boundAssetId"])) is not None
        assert await session.get(MaterialAsset, UUID(material_bound["boundAssetId"])) is not None


async def test_rebind_requires_a_bound_image(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
) -> None:
    headers = _auth(_token(mint_token, seeded_teacher))
    for image_id, status in ((seeded.pending, "pending"), (seeded.ignored, "ignored")):
        response = await client.post(
            _loose_url(seeded, image_id, "rebind"),
            json={"questionId": str(seeded.questions["11"])},
            headers=headers,
        )
        assert response.status_code == 409, response.text
        body = response.json()
        assert (body["code"], body["extra"]) == ("loose_image_status_conflict", {"status": status})
    assert recording_cropper.calls == []


async def test_rebind_outside_this_tenant_or_document_is_not_found(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    bound = await _bind(client, token, seeded, seeded.pending, {"questionId": str(seeded.questions["10"])})
    q11 = {"questionId": str(seeded.questions["11"])}
    cases = [
        (_loose_url(seeded, seeded.foreign_image, "rebind", document_id=seeded.foreign_document_id), q11),
        (_loose_url(seeded, seeded.other_document_image, "rebind"), q11),
        (_loose_url(seeded, uuid4(), "rebind"), q11),
        # 图在本卷、已绑定，但新目标不在本卷。
        (_loose_url(seeded, seeded.pending, "rebind"), {"materialId": str(uuid4())}),
        (_loose_url(seeded, seeded.pending, "rebind"), {"questionId": str(uuid4())}),
    ]
    for url, payload in cases:
        response = await client.post(url, json=payload, headers=_auth(token))
        assert response.status_code == 404, (url, payload, response.text)
    assert len(recording_cropper.calls) == 1
    async with session_factory() as session:
        image = await session.get(DocumentImage, seeded.pending)
        asset = await session.get(QuestionAsset, UUID(bound["boundAssetId"]))
    # 404 在任何写之前——原绑定原封不动。
    assert image is not None
    assert (image.status, image.bound_question_id) == (LooseImageStatus.BOUND, seeded.questions["10"])
    assert asset is not None


async def test_unbind_dissolves_an_image_only_material_but_keeps_one_with_content_or_other_images(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded: Seeded,
    recording_cropper: _RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    token = _token(mint_token, seeded_teacher)
    headers = _auth(token)
    first = await _bind(client, token, seeded, seeded.pending, _ids(seeded, "10", "11"))
    shared = UUID(first["boundMaterialId"])
    await _bind(client, token, seeded, seeded.pending_other, {"materialId": str(shared)})

    # 材料还有另一张图 → 解除一张不拆材料。
    unbound = await client.post(_loose_url(seeded, seeded.pending, "unbind"), headers=headers)
    assert unbound.status_code == 200, unbound.text
    assert shared in await _materials(session_factory, seeded.document_id)
    assert (await _membership(session_factory, seeded))["10"] == (shared, 0)

    # 最后一张图也解除 → 只剩空壳 → 拆开，小题回到普通题。
    unbound = await client.post(_loose_url(seeded, seeded.pending_other, "unbind"), headers=headers)
    assert unbound.status_code == 200, unbound.text
    assert unbound.json()["status"] == "pending"
    assert shared not in await _materials(session_factory, seeded.document_id)
    membership = await _membership(session_factory, seeded)
    assert (membership["10"], membership["11"]) == ((None, None), (None, None))

    # 有正文的材料：解除它唯一的图也保留。
    await _bind(client, token, seeded, seeded.pending, {"materialId": str(seeded.material_id)})
    unbound = await client.post(_loose_url(seeded, seeded.pending, "unbind"), headers=headers)
    assert unbound.status_code == 200, unbound.text
    assert seeded.material_id in await _materials(session_factory, seeded.document_id)
    assert (await _membership(session_factory, seeded))["12"] == (seeded.material_id, 1)
