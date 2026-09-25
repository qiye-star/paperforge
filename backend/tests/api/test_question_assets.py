"""题目图片资产 CRUD —— ``GET/POST /questions/{id}/assets`` 与

``PATCH/DELETE /questions/{id}/assets/{asset_id}``（docs/rebuild/10 §2.4d、实施计划 §1.2）。

覆盖：创建（裁剪确实走了 ``ImageCropPort``、入参是页面字节 + 百分比框、``crop_key``
落库、``nativeWidth/Height`` 来自**裁剪结果**而不是页图尺寸、``position`` 追加在末尾、
``imageUrl`` 指向裁剪对象）/ 重复 ``optionKey`` 的两条 409 路径（先查后改的预检 + 并发
窗口的 ``IntegrityError`` 翻译）/ ``role=option`` 缺 ``optionKey`` 的 422（两个方向：
创建时给、PATCH 时改）/ 逐字段组的"其余不动" / DELETE 204 且**存储对象刻意保留**（交给
GC）/ 四个端点的跨租户与跨文档 404。

**这些断言全部打库**（``session_factory`` 直查），不只看状态码——"没写入"这件事只有行
状态能证明；"对象还在存储里"也只有 ``memory_storage.raw_objects()`` 能证明。
"""

from __future__ import annotations

from typing import Any, NamedTuple
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import AssetKind, AssetRole, AssetSource
from jianti_adapters.db.models.bank import QuestionAsset
from jianti_adapters.db.models.ingestion import Document, Page
from jianti_adapters.ingestion.cropper import StubCropper
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.main import app
from jianti_api.routers import questions as questions_router
from jianti_domains.ingestion.ports import CropResult, PercentBox
from jianti_domains.storage_keys import Bucket, crop_key, page_key
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher


def _auth_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


#: 0-100 百分比、原点左上——与 ``PercentBox`` 同一坐标系，刻意不用整数边界，
#: 好让"百分比原样透传"这件事能被断言抓到。
_BBOX = {"x": 12.5, "y": 30.0, "width": 40.0, "height": 25.5}

_PAGE_BYTES = b"\xff\xd8\xff\xe0-page-image-bytes"


def _url_key(url: str) -> str:
    """从预签名 URL 里取回对象 key（``InMemoryStorage`` 把它放在 ``key`` query 参数里）。

    ``parse_qs`` 会做一次百分号解码——不能拿未解码的 URL 直接 ``in`` 比对：``urlencode``
    会把 key 里的 ``/`` 编码成 ``%2F``。
    """
    return parse_qs(urlsplit(url).query)["key"][0]


def _stored_keys(store: InMemoryStorage) -> set[str]:
    """对象存储里现存的全部 key——``raw_objects()`` 是按 ``(bucket, key)`` 索引的。"""
    return {key for _bucket, key in store.raw_objects()}


# ── 夹具与直查辅助 ───────────────────────────────────────────


class RecordingCropper:
    """记录每次 ``crop()`` 的入参、返回固定元信息的 ``ImageCropPort`` 测试替身。

    用它而不是 ``StubCropper`` 的两个理由：断言"落到 Port 上的确实是这一页的字节 + 这一个
    百分比框"，以及让裁剪结果的宽高（640×480）与页图尺寸（1000×1400）**不同**——
    否则 ``nativeWidth`` 到底取自哪边就分不清了。
    """

    def __init__(
        self,
        *,
        data: bytes = b"\xff\xd8cropped",
        content_type: str = "image/jpeg",
        width: int = 640,
        height: int = 480,
    ) -> None:
        self._result = CropResult(data=data, content_type=content_type, width=width, height=height)
        self.calls: list[tuple[bytes, PercentBox]] = []

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        self.calls.append((page_image, box))
        return self._result


@pytest_asyncio.fixture(loop_scope="session")
async def recording_cropper() -> Any:
    """把 ``Depends(cropper)`` 换成记录入参的假实现，测试结束原样摘掉覆盖。

    必须是显式的 set/pop 而不是 ``monkeypatch``：``app.dependency_overrides`` 是应用级
    全局字典，漏摘会让同一个 pytest 进程里后面的测试悄悄拿到这个假裁剪器。
    """
    cropper = RecordingCropper()
    app.dependency_overrides[questions_router.cropper] = lambda: cropper
    try:
        yield cropper
    finally:
        app.dependency_overrides.pop(questions_router.cropper, None)


@pytest_asyncio.fixture(loop_scope="session")
async def stub_cropper() -> Any:
    """真正满足 ``ImageCropPort`` 协议的 ``StubCropper``——只关心"有没有 409"的测试用它。"""
    stub = StubCropper(width=320, height=200)
    app.dependency_overrides[questions_router.cropper] = lambda: stub
    try:
        yield stub
    finally:
        app.dependency_overrides.pop(questions_router.cropper, None)


class SeededPages(NamedTuple):
    page: Page  # home 文档第 1 页（对象已写进 memory_storage）
    foreign_page: Page  # **同租户**另一份文档的页
    other_tenant_page: Page  # 他租户文档的页


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_pages(
    session_factory: async_sessionmaker[AsyncSession],
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
) -> SeededPages:
    """三张页图，外加把它们的字节真的摆进内存对象存储。

    三份对象的字节都摆进去：跨文档/跨租户那两个 404 因此只能由"页不属于本题所在文档"
    解释，而不是碰巧撞在"对象不存在"上（存储缺失是另一个错误码）。
    """
    async with session_factory() as session:
        foreign_document = Document(
            tenant_id=seeded_teacher.home_tenant.id,
            name="同租户另一份卷",
            mime_type="application/pdf",
            page_count=1,
        )
        session.add(foreign_document)
        await session.flush()

        def _make(document: Document) -> Page:
            return Page(
                tenant_id=document.tenant_id,
                document_id=document.id,
                page_number=1,
                storage_key=page_key(document.id, 1, "a" * 64, "jpg"),
                width=1000,
                height=1400,
                status="ready",
            )

        page = _make(seeded_questions.document)
        foreign_page = _make(foreign_document)
        other_tenant_page = _make(seeded_questions.other_document)
        session.add_all([page, foreign_page, other_tenant_page])
        await session.commit()

    for row in (page, foreign_page, other_tenant_page):
        await memory_storage.put_bytes(
            row.storage_key,
            _PAGE_BYTES,
            bucket=Bucket.DOCUMENTS,
            content_type="image/jpeg",
        )
    return SeededPages(
        page=page, foreign_page=foreign_page, other_tenant_page=other_tenant_page
    )


@pytest_asyncio.fixture(loop_scope="session")
async def partial_option_key_index(db_engine: AsyncEngine) -> None:
    """在内存 SQLite 上手工补回 ``conftest`` 摘掉的那条部分唯一索引。

    ``_SQLITE_INCOMPATIBLE_INDEXES`` 摘它，是因为 SQLAlchemy 把 ``postgresql_where`` 在
    SQLite 方言下**降级成一个没有 WHERE 的普通唯一索引**（于是两个 ``option_key IS NULL``
    都插不进去）。但 SQLite 自己**原生支持**带 WHERE 的部分唯一索引，所以这里可以按 PG 的
    原意原样补一条：只有这样，"预检失效、写下去才撞约束"的那扇并发窗口才会真的撞上，
    ``except IntegrityError`` 那条分支才测得到（索引真实部署到 PG 时的行为由
    ``tests/integration/test_asset_option_key.py`` 打真实 Postgres 覆盖）。
    """
    async with db_engine.begin() as conn:
        await conn.exec_driver_sql(
            "CREATE UNIQUE INDEX uq_question_assets_qid_option_key_sqlite "
            "ON question_assets (question_id, option_key) WHERE option_key IS NOT NULL"
        )


async def _asset_state(
    session_factory: async_sessionmaker[AsyncSession], asset_id: UUID
) -> QuestionAsset:
    async with session_factory() as session:
        return (
            await session.execute(select(QuestionAsset).where(QuestionAsset.id == asset_id))
        ).scalar_one()


async def _assets_of(
    session_factory: async_sessionmaker[AsyncSession], question_id: UUID
) -> list[QuestionAsset]:
    async with session_factory() as session:
        return list(
            (
                await session.execute(
                    select(QuestionAsset)
                    .where(QuestionAsset.question_id == question_id)
                    .order_by(QuestionAsset.position, QuestionAsset.created_at, QuestionAsset.id)
                )
            )
            .scalars()
            .all()
        )


def _create_body(page_id: UUID, **overrides: object) -> dict[str, object]:
    body: dict[str, object] = {"pageId": str(page_id), "bbox": _BBOX, "role": "question"}
    body.update(overrides)
    return body


async def _seed_asset(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    question_id: UUID,
    tenant_id: UUID,
    page_id: UUID | None = None,
    position: int = 0,
    role: AssetRole = AssetRole.QUESTION,
    option_key: str | None = None,
    crop_key_value: str | None = None,
    source_key: str | None = None,
    source: AssetSource | None = AssetSource.RENDERED_CROP,
    label: str = "题图",
) -> UUID:
    """直接往库里种一张资产——给"读取/局部更新"这类测试准备既有的行，不走 HTTP。"""
    async with session_factory() as session:
        asset = QuestionAsset(
            tenant_id=tenant_id,
            question_id=question_id,
            page_id=page_id,
            kind=AssetKind.FIGURE,
            role=role,
            option_key=option_key,
            label=label,
            source_key=source_key,
            crop_key=crop_key_value,
            source=source,
            native_width=640,
            native_height=480,
            bbox=_BBOX,
            position=position,
        )
        session.add(asset)
        await session.commit()
        return asset.id


# ── POST /questions/{id}/assets ──────────────────────────────


async def test_create_asset_crops_via_port_and_writes_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    recording_cropper: RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id),
    )
    assert response.status_code == 201, response.text
    body = response.json()

    # 裁剪确实走了 ImageCropPort，入参是**这一页的字节**与**这一个百分比框**。
    assert len(recording_cropper.calls) == 1
    page_image, box = recording_cropper.calls[0]
    assert page_image == _PAGE_BYTES
    assert (box.x, box.y, box.width, box.height) == (12.5, 30.0, 40.0, 25.5)

    asset_id = UUID(body["id"])
    expected_key = crop_key(seeded_questions.document.id, target.id, asset_id)
    assert body["pageId"] == str(seeded_pages.page.id)
    assert body["role"] == "question"
    assert body["kind"] == "figure"
    assert body["label"] == "题图"
    assert body["source"] == "rendered_crop"
    assert body["sourceKey"] is None
    assert body["cropKey"] == expected_key
    assert body["optionKey"] is None
    assert body["position"] == 0
    # 宽高来自**裁剪结果**（640×480），不是页图尺寸（1000×1400）。
    assert body["nativeWidth"] == 640
    assert body["nativeHeight"] == 480
    assert body["bbox"] == _BBOX
    assert body["createdAt"]

    # imageUrl 是现场签发的下载 URL，指向裁剪对象本身。
    assert _url_key(body["imageUrl"]) == expected_key
    assert "memory.invalid/documents" in body["imageUrl"]

    row = await _asset_state(session_factory, asset_id)
    assert row.tenant_id == seeded_teacher.home_tenant.id
    assert row.question_id == target.id
    assert row.page_id == seeded_pages.page.id
    assert row.crop_key == expected_key
    assert row.source_key is None
    assert row.source == AssetSource.RENDERED_CROP
    assert row.native_width == 640
    assert row.native_height == 480
    assert row.bbox == _BBOX
    assert row.position == 0
    assert row.option_key is None

    # 裁剪产物真的落进了对象存储（crops/ 前缀，而不是只写了个 key）。
    assert expected_key in _stored_keys(memory_storage)


async def test_create_asset_appends_at_end_of_position(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """已有 0、1 两张 → 新的一张是 2（``max+1``），不是 0 或 3。"""
    target = seeded_questions.questions[0]
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
        position=0,
    )
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
        position=1,
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id),
    )
    assert response.status_code == 201, response.text
    assert response.json()["position"] == 2

    positions = [asset.position for asset in await _assets_of(session_factory, target.id)]
    assert positions == [0, 1, 2]


async def test_create_asset_first_on_question_is_position_zero(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{seeded_questions.questions[0].id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id),
    )
    assert response.status_code == 201, response.text
    assert response.json()["position"] == 0


async def test_create_option_asset_keeps_option_key_and_defaults_label(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``role=option`` + ``optionKey``；默认文案只有 ``answer`` 才有专属的一档。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="option", optionKey="A"),
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["role"] == "option"
    assert body["optionKey"] == "A"
    assert body["label"] == "题图"

    row = await _asset_state(session_factory, UUID(body["id"]))
    assert row.role == AssetRole.OPTION
    assert row.option_key == "A"


async def test_create_answer_asset_uses_answer_label(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{seeded_questions.questions[0].id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="answer"),
    )
    assert response.status_code == 201, response.text
    assert response.json()["label"] == "答案图"


async def test_create_asset_honours_explicit_label_and_kind(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, label="表格一", kind="table"),
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["label"] == "表格一"
    assert body["kind"] == "table"
    row = await _asset_state(session_factory, UUID(body["id"]))
    assert row.label == "表格一"
    assert row.kind == AssetKind.TABLE


async def test_create_option_role_without_option_key_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="option"),
    )
    assert response.status_code == 422, response.text
    # 校验在裁剪之前——一次注定失败的请求不该先花一次解码 + 一次上传。
    assert await _assets_of(session_factory, target.id) == []
    assert len(_stored_keys(memory_storage)) == 3  # 只剩播种的三张页图


async def test_create_empty_option_key_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
) -> None:
    """空串不是选项字母，却会白占掉那个部分唯一索引的槽位——挡在 422。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{seeded_questions.questions[0].id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="option", optionKey=""),
    )
    assert response.status_code == 422


async def test_create_duplicate_option_key_is_409_conflict(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    recording_cropper: RecordingCropper,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    """同题已有 ``optionKey='A'`` → 再建一张选项 A 的图：409 ``conflict``，什么都不写。

    预检排在裁剪之前，所以这一次裁剪器**一次都没被调用**，存储里也不会多出孤儿对象。
    """
    target = seeded_questions.questions[0]
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
        role=AssetRole.OPTION,
        option_key="A",
    )
    before_objects = len(memory_storage.raw_objects())

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="option", optionKey="A"),
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "conflict"

    assert recording_cropper.calls == []
    assert len(await _assets_of(session_factory, target.id)) == 1
    assert len(memory_storage.raw_objects()) == before_objects


async def test_create_duplicate_option_key_is_role_independent(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """预检与部分唯一索引**逐字对齐**：只看 ``question_id + option_key``，不看 role。

    "打散"（角色改回 ``question``、``optionKey`` 没清空）之后那张图仍然占着槽位——
    数据库会拒绝，预检必须如实反映，否则预检放行的写入会在 flush 时撞成 500。
    """
    target = seeded_questions.questions[0]
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
        role=AssetRole.QUESTION,
        option_key="A",
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="option", optionKey="A"),
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "conflict"


async def test_create_multiple_null_option_keys_coexist(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """``option_key IS NULL`` 的行不受唯一约束限制——多张普通题图并存。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    for _ in range(2):
        response = await client.post(
            f"/questions/{target.id}/assets",
            headers=_auth_headers(token),
            json=_create_body(seeded_pages.page.id),
        )
        assert response.status_code == 201, response.text
    rows = await _assets_of(session_factory, target.id)
    assert [row.position for row in rows] == [0, 1]
    assert [row.option_key for row in rows] == [None, None]


async def test_create_integrity_error_path_is_translated_to_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    partial_option_key_index: None,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发窗口：预检说"没人占"、写下去仍撞部分唯一索引 → 409，不能冒成 500。

    用"第一次调用返回 False、之后走真实现"的包装假装预检恰好落在那扇窗口里——
    索引由 ``partial_option_key_index`` 手工补在 SQLite 上（见该夹具说明）。

    对象**先写存储、后写行**，所以这一次失败会在存储里留下一张孤儿裁剪图：这是设计
    （交给 ``jianti-admin gc-objects`` 的 mark-sweep），断言把它钉住，免得将来有人
    顺手加一条"失败就同步删对象"。
    """
    target = seeded_questions.questions[0]
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
        role=AssetRole.OPTION,
        option_key="A",
    )
    before_objects = len(memory_storage.raw_objects())

    real = questions_router._option_key_taken
    calls = {"count": 0}

    async def _flaky(*args: Any, **kwargs: Any) -> bool:
        calls["count"] += 1
        if calls["count"] == 1:
            return False
        return await real(*args, **kwargs)

    monkeypatch.setattr(questions_router, "_option_key_taken", _flaky)

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, role="option", optionKey="A"),
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "conflict"
    assert calls["count"] >= 2

    assert len(await _assets_of(session_factory, target.id)) == 1
    # 孤儿对象**故意**留着（mark-sweep 回收），不是"删干净了"。
    assert len(memory_storage.raw_objects()) == before_objects + 1


async def test_create_missing_question_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_pages: SeededPages,
    stub_cropper: Any,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{uuid4()}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_create_cross_tenant_question_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """拿他租户的题 id 建资产：404，且不落任何行。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{seeded_questions.other_question.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.other_tenant_page.id),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
    assert await _assets_of(session_factory, seeded_questions.other_question.id) == []


async def test_create_page_of_another_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """**同租户**另一份文档的页——不校验就会把题图挂到几何信息对不上的页上。"""
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.foreign_page.id),
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert await _assets_of(session_factory, target.id) == []


async def test_create_page_of_another_tenant_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{target.id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.other_tenant_page.id),
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert await _assets_of(session_factory, target.id) == []


async def test_create_missing_page_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    stub_cropper: Any,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{seeded_questions.questions[0].id}/assets",
        headers=_auth_headers(token),
        json=_create_body(uuid4()),
    )
    assert response.status_code == 404


async def test_create_rejects_unknown_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    stub_cropper: Any,
) -> None:
    """``position``/``source`` 由服务端决定，不接受客户端指定。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.post(
        f"/questions/{seeded_questions.questions[0].id}/assets",
        headers=_auth_headers(token),
        json=_create_body(seeded_pages.page.id, position=99),
    )
    assert response.status_code == 422


async def test_create_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.post(
        f"/questions/{seeded_questions.questions[0].id}/assets",
        json=_create_body(uuid4()),
    )
    assert response.status_code == 401


# ── GET /questions/{id}/assets ───────────────────────────────


async def test_list_assets_is_empty_for_a_question_without_assets(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/questions/{seeded_questions.questions[0].id}/assets", headers=_auth_headers(token)
    )
    assert response.status_code == 200, response.text
    assert response.json() == []


async def test_list_assets_orders_by_position_and_signs_every_row(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """三种 key 形态各来一行：只有 ``cropKey``、只有 ``sourceKey``、两个都空。

    ``imageUrl`` 必须是**每次请求现场重签**的（预签名 URL 会过期），且优先级是
    ``cropKey`` > ``sourceKey``；两个都空的那一行老老实实给 ``null``，不是空串。
    """
    target = seeded_questions.questions[0]
    document_id = seeded_questions.document.id
    crop_asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
        position=0,
        crop_key_value=crop_key(document_id, target.id, uuid4()),
    )
    xobject_asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        position=1,
        source_key=f"documents/{document_id}/xobjects/{'b' * 64}.jpg",
        source=AssetSource.PDF_XOBJECT,
    )
    empty_asset_id = await _seed_asset(
        session_factory, question_id=target.id, tenant_id=seeded_teacher.home_tenant.id, position=2
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/questions/{target.id}/assets", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    items = response.json()
    assert [UUID(item["id"]) for item in items] == [
        crop_asset_id,
        xobject_asset_id,
        empty_asset_id,
    ]

    crop_row = await _asset_state(session_factory, crop_asset_id)
    assert _url_key(items[0]["imageUrl"]) == crop_row.crop_key

    xobject_row = await _asset_state(session_factory, xobject_asset_id)
    assert _url_key(items[1]["imageUrl"]) == xobject_row.source_key
    assert items[1]["source"] == "pdf_xobject"

    assert items[2]["imageUrl"] is None
    assert items[2]["cropKey"] is None
    assert items[2]["sourceKey"] is None


async def test_list_assets_signs_urls_for_rows_never_touched_by_the_create_handler(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """直接种进库的行也能拿到 ``imageUrl``——它只由 ``cropKey`` 现算，不落任何列。

    （``question_assets`` 表里根本没有"URL"这一列：URL 存进库就只剩 300 秒的寿命。）
    """
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        crop_key_value=crop_key(seeded_questions.document.id, target.id, uuid4()),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/questions/{target.id}/assets", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    item = response.json()[0]
    assert UUID(item["id"]) == asset_id
    assert item["imageUrl"]
    assert _url_key(item["imageUrl"]) == (await _asset_state(session_factory, asset_id)).crop_key


async def test_list_assets_ignores_other_questions_and_tenants(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """同租户另一道题的资产、他租户同题号的资产都不许漏进来。"""
    target = seeded_questions.questions[0]
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        crop_key_value=crop_key(seeded_questions.document.id, target.id, uuid4()),
    )
    await _seed_asset(
        session_factory,
        question_id=seeded_questions.questions[1].id,
        tenant_id=seeded_teacher.home_tenant.id,
    )
    await _seed_asset(
        session_factory,
        question_id=seeded_questions.other_question.id,
        tenant_id=seeded_teacher.other_tenant.id,
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/questions/{target.id}/assets", headers=_auth_headers(token))
    assert response.status_code == 200, response.text
    assert len(response.json()) == 1


async def test_list_assets_missing_question_is_404(
    client: AsyncClient, mint_token: MintTokenFn, seeded_teacher: SeededTeacher
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/questions/{uuid4()}/assets", headers=_auth_headers(token))
    assert response.status_code == 404


async def test_list_assets_cross_tenant_question_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(
        f"/questions/{seeded_questions.other_question.id}/assets", headers=_auth_headers(token)
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_list_assets_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.get(f"/questions/{seeded_questions.questions[0].id}/assets")
    assert response.status_code == 401


async def test_list_assets_with_key_of_another_tenants_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """签名前逐 key 走 ``files_acl.authorize_key``（与 ``GET /files/url`` 同一个助手）。

    一行 ``crop_key`` 指向**别的租户**文档的资产：不给它签 URL，也不假装没事——
    整条读路径 404。这条不变量在正常数据下永远不触发（``crop_key`` 由服务端从本题所在
    文档构造），它挡的是"库里出现了一条指向别人对象的行"这种脏数据。
    """
    target = seeded_questions.questions[0]
    await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        crop_key_value=crop_key(seeded_questions.other_document.id, target.id, uuid4()),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.get(f"/questions/{target.id}/assets", headers=_auth_headers(token))
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"


async def test_patch_response_never_signs_a_url_for_a_key_of_another_tenant(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """写路径的响应也要签 URL，所以那条归属校验不能只在读路径上做。

    校验的粒度与 ``files_acl`` 一致是**租户级**的（"key 里的文档属于当前租户"），不是
    "key 必须属于这道题"——同租户的兄弟文档本来就允许通过 ``GET /files/url`` 直接签，
    在这里额外收窄不会多挡住任何人，只会让规则多出一份不一致的副本。
    """
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        crop_key_value=crop_key(seeded_questions.other_document.id, target.id, uuid4()),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"label": "改名不改 key"},
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    # 这里的 404 发生在写入之后（响应组装阶段才签 URL），所以 label 其实已经落库了——
    # 这条路只在脏数据上可达（正常写入的 key 永远指向本题所在文档），不值得为它把签名
    # 提到写入之前、给两条路径安排不同的顺序。这里不断言行状态，只钉响应形状。


# ── PATCH /questions/{id}/assets/{asset_id} ──────────────────


async def _seed_option_asset(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    question_id: UUID,
    tenant_id: UUID,
    option_key: str,
    position: int = 0,
) -> UUID:
    return await _seed_asset(
        session_factory,
        question_id=question_id,
        tenant_id=tenant_id,
        role=AssetRole.OPTION,
        option_key=option_key,
        position=position,
    )


async def test_patch_label_bbox_and_role_partially(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """只改请求里出现的三个字段——其余逐项钉住（含没有 HTTP 入口可改的 ``crop_key``）。"""
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="Z",
        source_key=f"documents/{seeded_questions.document.id}/xobjects/{'c' * 64}.jpg",
        source=AssetSource.PDF_XOBJECT,
        label="旧标签",
    )
    before = await _asset_state(session_factory, asset_id)
    new_bbox = {"x": 1.0, "y": 2.0, "width": 3.0, "height": 4.0}

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"label": "新标签", "bbox": new_bbox, "role": "answer"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["label"] == "新标签"
    assert body["bbox"] == new_bbox
    assert body["role"] == "answer"

    after = await _asset_state(session_factory, asset_id)
    assert after.label == "新标签"
    assert after.bbox == new_bbox
    assert after.role == AssetRole.ANSWER
    # 没碰的字段一个都没动。
    assert after.option_key == before.option_key == "Z"
    assert after.source_key == before.source_key
    assert after.crop_key == before.crop_key
    assert after.source == before.source == AssetSource.PDF_XOBJECT
    assert after.native_width == before.native_width
    assert after.native_height == before.native_height
    assert after.position == before.position
    assert after.kind == before.kind
    assert after.page_id == before.page_id
    assert after.created_at == before.created_at


async def test_patch_position_and_kind(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory, question_id=target.id, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"position": 5, "kind": "graph"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["position"] == 5
    assert body["kind"] == "graph"
    row = await _asset_state(session_factory, asset_id)
    assert row.position == 5
    assert row.kind == AssetKind.GRAPH


async def test_patch_empty_body_is_a_noop(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        label="原样",
        option_key="A",
    )
    before = await _asset_state(session_factory, asset_id)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}", headers=_auth_headers(token), json={}
    )
    assert response.status_code == 200, response.text
    after = await _asset_state(session_factory, asset_id)
    assert (after.label, after.option_key, after.role, after.position) == (
        before.label,
        before.option_key,
        before.role,
        before.position,
    )


async def test_patch_option_key_can_be_unbound_with_role_change(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """「打散」：``optionKey`` 显式 ``null`` + 角色改回 ``question``。

    反向规则刻意不做（``role != option`` 时不清 ``optionKey`` 也行），所以这里一起送是
    为了同时证明显式 ``null`` 真的把列清空了，而不是被当成"没传"。
    """
    target = seeded_questions.questions[0]
    asset_id = await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="B",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"role": "question", "optionKey": None},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["role"] == "question"
    assert body["optionKey"] is None
    row = await _asset_state(session_factory, asset_id)
    assert row.option_key is None
    assert row.role == AssetRole.QUESTION


async def test_patch_option_key_can_be_moved_to_another_option(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    asset_id = await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="A",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"optionKey": "C"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["optionKey"] == "C"
    assert (await _asset_state(session_factory, asset_id)).option_key == "C"


async def test_patch_option_key_to_its_own_value_is_ok(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """预检必须排除自己，否则"重写成原值"会被自己挡住。"""
    target = seeded_questions.questions[0]
    asset_id = await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="A",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"optionKey": "A"},
    )
    assert response.status_code == 200, response.text


async def test_patch_role_to_option_without_option_key_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory, question_id=target.id, tenant_id=seeded_teacher.home_tenant.id
    )
    before = await _asset_state(session_factory, asset_id)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"role": "option"},
    )
    assert response.status_code == 422, response.text
    assert (await _asset_state(session_factory, asset_id)).role == before.role


async def test_patch_role_to_option_using_existing_option_key_is_ok(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """判定用的是"改完之后"的值：库里已有 ``optionKey``，只改角色就该放行。"""
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="D",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"role": "option"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["role"] == "option"
    assert body["optionKey"] == "D"


async def test_patch_role_to_option_with_own_option_key_atomically_is_ok(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """两个字段一次送来——这是唯一能一步到位的顺序组合。"""
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory, question_id=target.id, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"role": "option", "optionKey": "E"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["role"] == "option"
    assert body["optionKey"] == "E"


async def test_patch_duplicate_option_key_is_409_conflict(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """A 已被占用 → 把 B 改成 A：409 ``conflict``，B 原样留在库里。"""
    target = seeded_questions.questions[0]
    await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="A",
        position=0,
    )
    asset_id = await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="B",
        position=1,
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"optionKey": "A", "label": "不该落库"},
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "conflict"

    row = await _asset_state(session_factory, asset_id)
    assert row.option_key == "B"
    assert row.label == "题图"


async def test_patch_integrity_error_path_is_translated_to_409(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    partial_option_key_index: None,
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发窗口的兜底（与 ``patch_question`` 同款）：预检失效 → 撞索引 → 仍是 409。"""
    target = seeded_questions.questions[0]
    await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="A",
        position=0,
    )
    asset_id = await _seed_option_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        option_key="B",
        position=1,
    )

    real = questions_router._option_key_taken
    calls = {"count": 0}

    async def _flaky(*args: Any, **kwargs: Any) -> bool:
        calls["count"] += 1
        if calls["count"] == 1:
            return False
        return await real(*args, **kwargs)

    monkeypatch.setattr(questions_router, "_option_key_taken", _flaky)

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"optionKey": "A"},
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "conflict"
    assert calls["count"] >= 2
    assert (await _asset_state(session_factory, asset_id)).option_key == "B"


async def test_patch_rejects_explicit_null_on_not_null_fields(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        label="原样",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    for field in ("role", "label", "bbox", "position", "kind"):
        response = await client.patch(
            f"/questions/{target.id}/assets/{asset_id}",
            headers=_auth_headers(token),
            json={field: None},
        )
        assert response.status_code == 422, (field, response.text)
    assert (await _asset_state(session_factory, asset_id)).label == "原样"


async def test_patch_rejects_unknown_field(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory, question_id=target.id, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{target.id}/assets/{asset_id}",
        headers=_auth_headers(token),
        json={"cropKey": "documents/x/crops/y/z.jpg"},
    )
    assert response.status_code == 422
    assert (await _asset_state(session_factory, asset_id)).crop_key is None


async def test_patch_asset_of_another_question_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """**同租户**另一道题的资产 id：路径上的 ``question_id`` 也进 WHERE，所以是 404。"""
    foreign_asset_id = await _seed_asset(
        session_factory,
        question_id=seeded_questions.questions[1].id,
        tenant_id=seeded_teacher.home_tenant.id,
        label="别人的题图",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}/assets/{foreign_asset_id}",
        headers=_auth_headers(token),
        json={"label": "越权改名"},
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert (await _asset_state(session_factory, foreign_asset_id)).label == "别人的题图"


async def test_patch_asset_cross_tenant_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    other_asset_id = await _seed_asset(
        session_factory,
        question_id=seeded_questions.other_question.id,
        tenant_id=seeded_teacher.other_tenant.id,
        label="他校题图",
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    # 拿他租户的题 id 打
    by_question = await client.patch(
        f"/questions/{seeded_questions.other_question.id}/assets/{other_asset_id}",
        headers=_auth_headers(token),
        json={"label": "越权"},
    )
    assert by_question.status_code == 404
    assert by_question.json()["code"] == "not_found"

    # 拿自己的题 id + 他租户的资产 id 打
    by_asset = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}/assets/{other_asset_id}",
        headers=_auth_headers(token),
        json={"label": "越权"},
    )
    assert by_asset.status_code == 404
    assert by_asset.json()["code"] == "not_found"

    assert (await _asset_state(session_factory, other_asset_id)).label == "他校题图"


async def test_patch_missing_asset_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}/assets/{uuid4()}",
        headers=_auth_headers(token),
        json={"label": "x"},
    )
    assert response.status_code == 404


async def test_patch_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.patch(
        f"/questions/{seeded_questions.questions[0].id}/assets/{uuid4()}",
        json={"label": "x"},
    )
    assert response.status_code == 401


# ── DELETE /questions/{id}/assets/{asset_id} ─────────────────


async def test_delete_asset_removes_row_but_keeps_storage_object(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    session_factory: async_sessionmaker[AsyncSession],
    memory_storage: InMemoryStorage,
) -> None:
    """204 无正文；行没了；**存储对象刻意留着**——回收是 ``jianti-admin gc-objects`` 的

    mark-sweep（24 小时宽限期），不是一次 HTTP 请求里的同步删除。这条断言是那条约定的
    守门人：谁加了同步删除，这里就会红。
    """
    target = seeded_questions.questions[0]
    asset_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        page_id=seeded_pages.page.id,
    )
    object_key = crop_key(seeded_questions.document.id, target.id, asset_id)
    await memory_storage.put_bytes(
        object_key, b"\xff\xd8crop", bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(
        f"/questions/{target.id}/assets/{asset_id}", headers=_auth_headers(token)
    )
    assert response.status_code == 204, response.text
    assert response.content == b""

    assert await _assets_of(session_factory, target.id) == []
    assert object_key in _stored_keys(memory_storage)


async def test_delete_asset_leaves_siblings_alone(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    target = seeded_questions.questions[0]
    keep_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        position=0,
        option_key="A",
    )
    doomed_id = await _seed_asset(
        session_factory,
        question_id=target.id,
        tenant_id=seeded_teacher.home_tenant.id,
        position=1,
    )

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(
        f"/questions/{target.id}/assets/{doomed_id}", headers=_auth_headers(token)
    )
    assert response.status_code == 204, response.text

    remaining = await _assets_of(session_factory, target.id)
    assert [asset.id for asset in remaining] == [keep_id]
    assert remaining[0].option_key == "A"


async def test_delete_asset_of_another_question_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    foreign_asset_id = await _seed_asset(
        session_factory,
        question_id=seeded_questions.questions[1].id,
        tenant_id=seeded_teacher.home_tenant.id,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(
        f"/questions/{seeded_questions.questions[0].id}/assets/{foreign_asset_id}",
        headers=_auth_headers(token),
    )
    assert response.status_code == 404
    assert (await _asset_state(session_factory, foreign_asset_id)) is not None


async def test_delete_asset_cross_tenant_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    other_asset_id = await _seed_asset(
        session_factory,
        question_id=seeded_questions.other_question.id,
        tenant_id=seeded_teacher.other_tenant.id,
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(
        f"/questions/{seeded_questions.other_question.id}/assets/{other_asset_id}",
        headers=_auth_headers(token),
    )
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
    assert (await _asset_state(session_factory, other_asset_id)) is not None


async def test_delete_missing_asset_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(
        f"/questions/{seeded_questions.questions[0].id}/assets/{uuid4()}",
        headers=_auth_headers(token),
    )
    assert response.status_code == 404


async def test_delete_asset_cross_tenant_question_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
) -> None:
    """他租户的题 id（资产 id 随便给）——题目本身就取不到，404。"""
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    response = await client.delete(
        f"/questions/{seeded_questions.other_question.id}/assets/{uuid4()}",
        headers=_auth_headers(token),
    )
    assert response.status_code == 404


async def test_delete_without_token_is_unauthenticated(
    client: AsyncClient, seeded_questions: SeededQuestions
) -> None:
    response = await client.delete(
        f"/questions/{seeded_questions.questions[0].id}/assets/{uuid4()}"
    )
    assert response.status_code == 401
