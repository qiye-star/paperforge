"""迁移 0011 的约束（docs/rebuild/10e §2.1）打真实 PostgreSQL：

- ``question_regions`` 唯一约束改为 ``(question_id, page_number, part)``——同一页上一题可以各有一段题面框与
  答案区，同一 part 仍然只能一段；``part`` 的 CHECK 拒绝未知取值；
- ``document_images`` 在 ``(document_id, page_number, image_key)`` 上唯一，``status``/``reason`` 是 CHECK；
- 删题 / 删材料时绑定指针 ``SET NULL``、删文档级联删掉待绑定图片、删材料级联删掉材料的图；
- §8.1（决策 37）：直接 await 路由函数走一遍一图多题的 bind → rebind → rebind → unbind——建材料、移成员、
  拆空材料、删建出的图在真实外键下都不报错（``tests/api`` 的内存 SQLite 没开外键，证明不了这一条）。

外层事务 + SAVEPOINT 隔离（``seed`` 夹具），测试结束整体回滚。
"""

from __future__ import annotations

from typing import Any, cast

from sqlalchemy import func, insert, select, text

from jianti_adapters.db.enums import LooseImageReason, LooseImageStatus, MaterialOrigin, RegionPart
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionRegion,
)
from jianti_adapters.db.models.ingestion import DocumentImage
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.routers import documents as documents_router
from jianti_api.routers.documents import LooseImageBindRequest, LooseImageOut
from jianti_core.types import Role, TenantContext
from jianti_domains.ingestion.ports import CropResult, PercentBox
from jianti_domains.storage_keys import Bucket
from tests.integration._helpers import assert_violates
from tests.integration._seed import Bundle, SeedFactory

_BOX = {"x": 5.0, "y": 10.0, "width": 90.0, "height": 10.0}


def _region_values(bundle: Bundle, question_id: Any, part: str) -> dict[str, Any]:
    return {
        "tenant_id": bundle.tenant.id,
        "question_id": question_id,
        "page_id": bundle.page.id,
        "page_number": 1,
        "bbox": _BOX,
        "position": 0,
        "source": "auto_text",
        "part": part,
        "created_at": bundle.document.created_at,
    }


async def test_a_question_can_have_a_question_box_and_an_answer_zone_on_the_same_page(
    seed: SeedFactory,
) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    await seed.session.execute(
        insert(QuestionRegion).values(**_region_values(bundle, question.id, "question"))
    )
    await seed.session.execute(insert(QuestionRegion).values(**_region_values(bundle, question.id, "answer")))

    parts = (
        await seed.session.execute(
            select(QuestionRegion.part)
            .where(QuestionRegion.question_id == question.id)
            .order_by(QuestionRegion.part)
        )
    ).scalars()
    assert list(parts) == [RegionPart.ANSWER, RegionPart.QUESTION]

    await assert_violates(
        seed.session,
        insert(QuestionRegion).values(**_region_values(bundle, question.id, "answer")),
        constraint="uq_question_regions_question_id_page_number_part",
    )
    # CHECK 要绕开 SQLAlchemy 的枚举校验（它在发语句之前就拒绝未知取值）才测得到数据库这一层。
    await assert_violates(
        seed.session,
        text(
            "INSERT INTO question_regions (id, tenant_id, question_id, page_number, bbox, position, source, "
            "part, created_at) VALUES (gen_random_uuid(), :tenant_id, :question_id, 2, '{}'::jsonb, 0, "
            "'auto_text', 'footer', now())"
        ).bindparams(tenant_id=bundle.tenant.id, question_id=question.id),
        constraint="ck_question_regions_question_regions_part",
    )


def _image_values(bundle: Bundle, **overrides: Any) -> dict[str, Any]:
    values: dict[str, Any] = {
        "tenant_id": bundle.tenant.id,
        "document_id": bundle.document.id,
        "page_id": bundle.page.id,
        "page_number": 1,
        "image_key": "img_p0_1",
        "bbox": _BOX,
        "reason": "after_answer",
        "candidates": [],
        "status": "pending",
        "created_at": bundle.document.created_at,
        "updated_at": bundle.document.created_at,
    }
    values.update(overrides)
    return values


async def test_document_images_are_unique_per_page_and_key_and_checked(seed: SeedFactory) -> None:
    bundle = await seed.bundle()
    await seed.session.execute(insert(DocumentImage).values(**_image_values(bundle)))
    # 同一页、不同 image_key / 同一 key、不同页 都可以。
    await seed.session.execute(insert(DocumentImage).values(**_image_values(bundle, image_key="img_p0_2")))
    await seed.session.execute(insert(DocumentImage).values(**_image_values(bundle, page_number=2)))

    await assert_violates(
        seed.session,
        insert(DocumentImage).values(**_image_values(bundle)),
        constraint="uq_document_images_document_id_page_number_image_key",
    )
    for key, reason, status, constraint in (
        ("x", "after_answer", "decided", "ck_document_images_document_images_status"),
        ("y", "somewhere", "pending", "ck_document_images_document_images_reason"),
    ):
        await assert_violates(
            seed.session,
            text(
                "INSERT INTO document_images (id, tenant_id, document_id, page_number, image_key, bbox, "
                "reason, candidates, status, created_at, updated_at) VALUES (gen_random_uuid(), :tenant_id, "
                "CAST(:document_id AS uuid), 1, :image_key, '{}'::jsonb, :reason, '[]'::jsonb, :status, "
                "now(), now())"
            ).bindparams(
                tenant_id=bundle.tenant.id,
                document_id=str(bundle.document.id),
                image_key=key,
                reason=reason,
                status=status,
            ),
            constraint=constraint,
        )


async def test_binding_pointers_are_set_null_and_owners_cascade(seed: SeedFactory) -> None:
    bundle = await seed.bundle()
    question = await seed.question(bundle.document, bundle.section, "1")
    material = QuestionMaterial(
        tenant_id=bundle.tenant.id,
        document_id=bundle.document.id,
        section_id=bundle.section.id,
        ordinal=1,
        content="材料",
        page_number=1,
        regions=[],
        origin=MaterialOrigin.MANUAL,
    )
    seed.session.add(material)
    await seed.session.flush()
    to_question = DocumentImage(
        **{
            **_image_values(bundle, image_key="q", status=LooseImageStatus.BOUND),
            "reason": LooseImageReason.AFTER_ANSWER,
            "bound_question_id": question.id,
        }
    )
    to_material = DocumentImage(
        **{
            **_image_values(bundle, image_key="m", status=LooseImageStatus.BOUND),
            "reason": LooseImageReason.SECTION_LEADING,
            "bound_material_id": material.id,
        }
    )
    material_asset = MaterialAsset(
        tenant_id=bundle.tenant.id,
        material_id=material.id,
        page_id=bundle.page.id,
        page_number=1,
        bbox=_BOX,
        storage_key=f"documents/{bundle.document.id}/crops/{material.id}/{material.id}.jpg",
    )
    seed.session.add_all([to_question, to_material, material_asset])
    await seed.session.flush()

    await seed.session.delete(question)
    await seed.session.delete(material)
    await seed.session.flush()
    await seed.session.refresh(to_question)
    await seed.session.refresh(to_material)
    assert (to_question.bound_question_id, to_material.bound_material_id) == (None, None)
    remaining_assets = (
        await seed.session.execute(select(MaterialAsset.id).where(MaterialAsset.material_id == material.id))
    ).all()
    assert remaining_assets == []

    await seed.session.delete(bundle.document)
    await seed.session.flush()
    remaining_images = (
        await seed.session.execute(
            select(DocumentImage.id).where(DocumentImage.document_id == bundle.document.id)
        )
    ).all()
    assert remaining_images == []


# ── 一图多题与改绑（§8.1，决策 37）：真实外键下走一遍 bind → rebind → rebind → unbind ─────────


class _FixedCropper:
    def __init__(self) -> None:
        self.calls = 0

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        self.calls += 1
        return CropResult(data=b"\xff\xd8cropped", content_type="image/jpeg", width=64, height=8)


async def _count(seed: SeedFactory, model: Any, *criteria: Any) -> int:
    """直接问数据库要行数，不读 ORM 身份映射。"""
    statement = select(func.count()).select_from(model).where(*criteria)
    return int((await seed.session.execute(statement)).scalar_one())


async def test_bind_rebind_and_unbind_keep_the_foreign_keys_consistent(seed: SeedFactory) -> None:
    tenant = await seed.tenant()
    uploader = await seed.user()  # 终审 C1：原卷只对上传者可见
    document = await seed.document(tenant.id, created_by=uploader.id)
    section = await seed.section(document)
    page_key = f"documents/{document.id}/pages/0001-{'c' * 64}.jpg"
    page = await seed.page(document, 1, storage_key=page_key)
    store = InMemoryStorage()
    await store.put_bytes(page_key, b"page", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    q1, q2, q3 = [await seed.question(document, section, number) for number in ("1", "2", "3")]

    def _material(content: str, origin: MaterialOrigin) -> QuestionMaterial:
        return QuestionMaterial(
            tenant_id=tenant.id,
            document_id=document.id,
            section_id=section.id,
            ordinal=1,
            content=content,
            page_number=1,
            regions=[],
            origin=origin,
        )

    kept, bare = _material("文言短文", MaterialOrigin.BETWEEN), _material("", MaterialOrigin.MANUAL)
    seed.session.add_all([kept, bare])
    await seed.session.flush()
    q1.material_id, q1.material_order = bare.id, 0
    q2.material_id, q2.material_order = kept.id, 0
    q3.material_id, q3.material_order = kept.id, 1
    image = DocumentImage(
        **{**_image_values(Bundle(tenant, document, section, page)), "reason": LooseImageReason.AFTER_ANSWER}
    )
    seed.session.add(image)
    await seed.session.flush()

    ctx = TenantContext(tenant_id=tenant.id, role=Role.TEACHER, user_id=uploader.id)
    cropper = _FixedCropper()

    async def _call(endpoint: str, **payload: Any) -> LooseImageOut:
        kwargs: dict[str, Any] = {
            "document_id": document.id,
            "loose_image_id": image.id,
            "ctx": ctx,
            "session": seed.session,
        }
        if endpoint != "unbind":
            kwargs |= {"payload": LooseImageBindRequest(**payload), "store": store, "crop_tool": cropper}
        handler = getattr(documents_router, f"{endpoint}_loose_image")
        return cast(LooseImageOut, await handler(**kwargs))

    in_document = QuestionMaterial.document_id == document.id
    of_tenant = MaterialAsset.tenant_id == tenant.id

    # 1) 勾第 1、2 题：不在同一则材料里 → 新建；第 1 题所在的空壳被移空 → 删；「文言短文」还剩第 3 题。
    out = await _call("bind", question_ids=[q2.id, q1.id])
    assert out.bound_material_id not in (None, kept.id, bare.id)
    assert await _count(seed, QuestionMaterial, in_document) == 2
    assert await _count(seed, QuestionMaterial, QuestionMaterial.id == bare.id) == 0
    assert await _count(seed, Question, Question.id == q3.id, Question.material_id == kept.id) == 1

    # 2) 改绑为只绑第 1 题：新建的那则材料只为这张图存在 → 拆开；第 1、2 题回到普通题。
    out = await _call("rebind", question_ids=[q1.id])
    assert (out.bound_question_id, out.bound_material_id) == (q1.id, None)
    assert await _count(seed, QuestionMaterial, in_document) == 1
    assert await _count(seed, Question, Question.id.in_([q1.id, q2.id]), Question.material_id.is_(None)) == 2
    assert await _count(seed, MaterialAsset, of_tenant) == 0
    question_asset = out.bound_asset_id

    # 3) 改绑到「文言短文」：题图删掉，材料的图建在它上面。
    out = await _call("rebind", material_id=kept.id)
    assert (out.bound_question_id, out.bound_material_id) == (None, kept.id)
    assert await _count(seed, QuestionAsset, QuestionAsset.id == question_asset) == 0
    assert await _count(seed, MaterialAsset, of_tenant, MaterialAsset.material_id == kept.id) == 1

    # 4) 解除：有正文的材料保留，图回到 pending。
    out = await _call("unbind")
    assert (out.status, out.bound_material_id, out.bound_asset_id) == (LooseImageStatus.PENDING, None, None)
    assert await _count(seed, QuestionMaterial, in_document) == 1
    assert await _count(seed, MaterialAsset, of_tenant) == 0
    assert cropper.calls == 3
