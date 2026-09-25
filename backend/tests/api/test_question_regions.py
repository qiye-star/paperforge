"""``PUT /questions/{id}/regions``：整体替换一道题的分段框选（有序），并同步题目主页面/主框。

对应 ``docs/rebuild/10`` §2.4 的框选调整落库点与 ``docs/plan/10-教师端-导入与审核-实施计划.md``
§1.2。两件事同时钉住：

1. 审核工作台里教师拖拽/改数值的框选结果能**落库**（此前全库没有任何写路径能产出真实的
   ``questions.bbox``——识题管道给每道题写的都是 ``bbox={}``，``QuestionPatchRequest`` 也没有
   bbox 字段）；
2. 落库之后 T8 的 re-extract 不再 422（它无 region 时回退读 ``questions.page_number + bbox``，
   而 ``bbox={}`` 会让回退分支直接 422）。最后一条测试把这条链路端到端跑一遍。

断言一律落到数据库状态（region 行本身 + 题目行的 ``page_number``/``bbox``），不只看状态码——
"旧行消失 / 新行落库 / 题目主框被同步"只有行状态能证明。模型用既有的 ``ScriptedModel`` 注入，
不新造机制。
"""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from typing import Any, NamedTuple
from uuid import UUID

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.models.bank import Question, QuestionRegion
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.ingestion import Document, Page
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import model
from jianti_api.main import app
from jianti_api.routers import questions as questions_router
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.ingestion.ports import CropResult, PercentBox
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol
from jianti_domains.ports import ModelDelta
from jianti_domains.storage_keys import Bucket, page_key
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

#: 页图字节只被 ``stat()`` + ``get_bytes()`` 读过（真正的解码发生在那之后），内容无关紧要。
_PAGE_BYTES = b"\xff\xd8\xff\xe0-page-image-bytes"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _box(x: float, y: float, width: float, height: float) -> dict[str, float]:
    return {"x": x, "y": y, "width": width, "height": height}


async def _seed_page(
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    *,
    tenant_id: UUID,
    document_id: UUID,
    page_number: int,
    number_seed: str,
) -> Page:
    """一份文档的一页（带真实存储对象）——``storageKey`` 用页种子字符凑出唯一 sha256。"""
    async with session_factory() as session:
        page = Page(
            tenant_id=tenant_id,
            document_id=document_id,
            page_number=page_number,
            storage_key=page_key(document_id, page_number, number_seed * 64, "jpg"),
            width=1000,
            height=1400,
            status="ready",
        )
        session.add(page)
        await session.commit()
    await memory_storage.put_bytes(
        page.storage_key, _PAGE_BYTES, bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
    )
    return page


async def _seed_region(
    session_factory: SessionFactory,
    *,
    question_id: UUID,
    tenant_id: UUID,
    page_id: UUID | None,
    page_number: int,
    bbox: dict[str, float],
    position: int,
) -> QuestionRegion:
    region = QuestionRegion(
        tenant_id=tenant_id,
        question_id=question_id,
        page_id=page_id,
        page_number=page_number,
        bbox=bbox,
        position=position,
    )
    async with session_factory() as session:
        session.add(region)
        await session.commit()
    return region


async def _regions(
    session_factory: SessionFactory, question_id: UUID
) -> Sequence[QuestionRegion]:
    """该题的分段框选，按 ``position`` 稳定序——落库顺序的硬证据。"""
    async with session_factory() as session:
        return list(
            (
                await session.execute(
                    select(QuestionRegion)
                    .where(QuestionRegion.question_id == question_id)
                    .order_by(QuestionRegion.position, QuestionRegion.page_number)
                )
            )
            .scalars()
            .all()
        )


async def _question_main(
    session_factory: SessionFactory, question_id: UUID
) -> tuple[int, dict[str, Any]]:
    """题目的主页面 + 主框（``questions.page_number``/``bbox``）——re-extract 无 region 时的回退输入。"""
    async with session_factory() as session:
        row = (
            await session.execute(select(Question).where(Question.id == question_id))
        ).scalar_one()
        return row.page_number, dict(row.bbox)


async def _put_regions(
    client: AsyncClient, token: str, question_id: UUID, regions: list[dict[str, Any]]
) -> Any:
    return await client.put(
        f"/questions/{question_id}/regions",
        headers=_auth(token),
        json={"regions": regions},
    )


# ── re-extract 端到端那条路径用的最小替身（写法照抄 test_question_reextract）──────


class SeededPages(NamedTuple):
    page_one: Page
    page_two: Page
    page_three: Page


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_pages(
    session_factory: SessionFactory,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
) -> SeededPages:
    """home 文档的前三页——region 有 ``UniqueConstraint(question_id, page_number)``，

    每块框选必须落在不同页上，所以"3 个 region"这条测试需要三页。
    """
    tenant_id = seeded_questions.document.tenant_id
    document_id = seeded_questions.document.id
    page_one = await _seed_page(
        session_factory, memory_storage, tenant_id=tenant_id, document_id=document_id,
        page_number=1, number_seed="a",
    )
    page_two = await _seed_page(
        session_factory, memory_storage, tenant_id=tenant_id, document_id=document_id,
        page_number=2, number_seed="b",
    )
    page_three = await _seed_page(
        session_factory, memory_storage, tenant_id=tenant_id, document_id=document_id,
        page_number=3, number_seed="c",
    )
    return SeededPages(page_one=page_one, page_two=page_two, page_three=page_three)


class RecordingCropper:
    """记录每次 ``crop()`` 入参、返回固定元信息的 ``ImageCropPort`` 测试替身。"""

    def __init__(self) -> None:
        self.calls: list[tuple[bytes, PercentBox]] = []

    async def crop(self, page_image: bytes, box: PercentBox) -> CropResult:
        self.calls.append((page_image, box))
        return CropResult(data=b"\xff\xd8cropped", content_type="image/jpeg", width=640, height=480)


@pytest_asyncio.fixture(loop_scope="session")
async def recording_cropper() -> Any:
    cropper = RecordingCropper()
    app.dependency_overrides[questions_router.cropper] = lambda: cropper
    try:
        yield cropper
    finally:
        app.dependency_overrides.pop(questions_router.cropper, None)


def _scripted(*events: str) -> ScriptedModel:
    deltas = (*(ModelDelta(text=event) for event in events), ModelDelta(done=True))
    return ScriptedModel(deltas=deltas)


@pytest.fixture
def scripted_model() -> Iterator[dict[str, ScriptedModel]]:
    holder: dict[str, ScriptedModel] = {"current": _scripted(_question_event())}
    app.dependency_overrides[model] = lambda: holder["current"]
    yield holder
    app.dependency_overrides.pop(model, None)


def _question_event() -> str:
    payload: dict[str, Any] = {
        "number": "1",
        "type": "single",
        "stem": "重新识别的题干",
        "options": [],
        "answer": "A",
        "analysis": "",
        "confidence": 0.93,
    }
    return json.dumps({"event": "question", "question": payload}, ensure_ascii=False)


async def _seed_profile(session_factory: SessionFactory) -> ModelProfile:
    """一条平台池多模态配置——``resolve_profile()`` 未指定 profile 时的第三级回退。"""
    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret("sk-test-secret-value", config)
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=PLATFORM_TENANT_ID,
            display_name="测试模型",
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            scope=ModelProfileScope.PLATFORM,
            base_url="https://example.com/v1",
            model="claude",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***alue",
            enabled=True,
            is_multimodal=True,
            timeout_ms=90_000,
        )
        session.add(row)
        await session.commit()
        return row


# ── 成功路径：整体替换 + 主框同步 ────────────────────────────────


async def test_replace_persists_ordered_regions_and_syncs_main_page_and_bbox(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    mint_token: MintTokenFn,
) -> None:
    """先种 2 个 region → 提交 3 个新的（含跨页）→ 旧行消失、新行 3 条、position 为 0/1/2，

    且题目的 ``page_number``/``bbox`` 等于**第一个** region——这是让 re-extract 可用的关键断言。
    """
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    old_one = await _seed_region(
        session_factory, question_id=question.id, tenant_id=tenant_id,
        page_id=seeded_pages.page_one.id, page_number=1,
        bbox=_box(1.0, 1.0, 2.0, 2.0), position=0,
    )
    old_two = await _seed_region(
        session_factory, question_id=question.id, tenant_id=tenant_id,
        page_id=seeded_pages.page_two.id, page_number=2,
        bbox=_box(2.0, 2.0, 3.0, 3.0), position=1,
    )

    # 顺序刻意打乱（第 3 页排最前）——数组顺序必须原样变成 position。
    response = await _put_regions(
        client,
        mint_token(),
        question.id,
        [
            {"pageId": str(seeded_pages.page_three.id), "pageNumber": 3,
             "bbox": _box(10.0, 10.0, 20.0, 20.0)},
            {"pageNumber": 1, "bbox": _box(30.0, 30.0, 40.0, 40.0)},  # 只给页码
            {"pageId": str(seeded_pages.page_two.id), "pageNumber": 2,
             "bbox": _box(50.0, 50.0, 25.0, 25.0)},
        ],
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["questionId"] == str(question.id)
    assert [r["pageNumber"] for r in body["regions"]] == [3, 1, 2]
    assert [r["position"] for r in body["regions"]] == [0, 1, 2]
    # 省略 pageId 的那条也被解析出真实页 id（回执形状与审核载荷一致）。
    assert body["regions"][1]["pageId"] == str(seeded_pages.page_one.id)

    rows = await _regions(session_factory, question.id)
    assert [row.id for row in rows] != [old_one.id, old_two.id]  # 旧行真的消失了
    assert [row.page_number for row in rows] == [3, 1, 2]
    assert [row.position for row in rows] == [0, 1, 2]
    assert rows[0].bbox == _box(10.0, 10.0, 20.0, 20.0)
    assert rows[1].page_id == seeded_pages.page_one.id

    # 题目主框同步成第一个 region。
    assert await _question_main(session_factory, question.id) == (
        3,
        _box(10.0, 10.0, 20.0, 20.0),
    )


async def test_empty_array_clears_regions_but_leaves_question_page_and_bbox(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    mint_token: MintTokenFn,
) -> None:
    """空数组 → region 全清；题目的 ``page_number``/``bbox`` **一个字段都不动**。

    清空框选不等于抹掉题目的主框：题目保留原样，才有"这道题其实没有框选、但仍知道它在哪一页"
    这个状态。
    """
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    await _seed_region(
        session_factory, question_id=question.id, tenant_id=tenant_id,
        page_id=seeded_pages.page_one.id, page_number=1,
        bbox=_box(1.0, 1.0, 2.0, 2.0), position=0,
    )
    # 把题目主框改成一个可辨认的值，证明空数组没有把它同步/清掉。
    async with session_factory() as session:
        row = (
            await session.execute(select(Question).where(Question.id == question.id))
        ).scalar_one()
        row.page_number = 1
        row.bbox = _box(7.0, 8.0, 9.0, 10.0)
        await session.commit()
    before = await _question_main(session_factory, question.id)

    response = await _put_regions(client, mint_token(), question.id, [])

    assert response.status_code == 200, response.text
    assert response.json()["regions"] == []
    assert await _regions(session_factory, question.id) == []
    assert await _question_main(session_factory, question.id) == before


# ── 失败路径：全部类型化错误 + 没有任何部分写 ────────────────────


async def test_duplicate_page_number_is_422_and_writes_nothing(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    mint_token: MintTokenFn,
) -> None:
    """同一次请求里两个 region 用同一页 → 422 **预检查**，且原来那行原封不动。

    数据库有 ``UniqueConstraint(question_id, page_number)``；不先预检查，delete + insert 会
    撞约束冒成 500。这里同时钉住"预检查发生在任何写入之前"。
    """
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    existing = await _seed_region(
        session_factory, question_id=question.id, tenant_id=tenant_id,
        page_id=seeded_pages.page_one.id, page_number=1,
        bbox=_box(1.0, 1.0, 2.0, 2.0), position=0,
    )
    before = await _question_main(session_factory, question.id)

    response = await _put_regions(
        client,
        mint_token(),
        question.id,
        [
            {"pageNumber": 1, "bbox": _box(10.0, 10.0, 20.0, 20.0)},
            {"pageNumber": 1, "bbox": _box(30.0, 30.0, 20.0, 20.0)},
        ],
    )

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    rows = await _regions(session_factory, question.id)
    assert [row.id for row in rows] == [existing.id]  # 一行都没变
    assert rows[0].bbox == _box(1.0, 1.0, 2.0, 2.0)
    assert await _question_main(session_factory, question.id) == before


async def test_page_id_from_another_document_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    memory_storage: InMemoryStorage,
    mint_token: MintTokenFn,
) -> None:
    """``pageId`` 指向**另一份文档**的页（即便同租户）→ 404，不落库。

    页码解析出来的本页与给定的 pageId 不一致即拒——否则能把框选挂到别的文档的页上，几何
    信息与那份页图对不上。
    """
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        sibling = Document(
            tenant_id=tenant_id, name="同租户的另卷", mime_type="application/pdf", page_count=1
        )
        session.add(sibling)
        await session.commit()
    other_page = await _seed_page(
        session_factory, memory_storage, tenant_id=tenant_id, document_id=sibling.id,
        page_number=1, number_seed="d",
    )

    response = await _put_regions(
        client,
        mint_token(),
        question.id,
        [{"pageId": str(other_page.id), "pageNumber": 1, "bbox": _box(10.0, 10.0, 20.0, 20.0)}],
    )

    assert response.status_code == 404, response.text
    assert await _regions(session_factory, question.id) == []


async def test_page_number_out_of_range_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    mint_token: MintTokenFn,
) -> None:
    """页码在这份文档里没有对应的页行 → 404，不落库、不改题目主框。"""
    question = seeded_questions.questions[0]
    before = await _question_main(session_factory, question.id)

    response = await _put_regions(
        client, mint_token(), question.id,
        [{"pageNumber": 99, "bbox": _box(10.0, 10.0, 20.0, 20.0)}],
    )

    assert response.status_code == 404, response.text
    assert await _regions(session_factory, question.id) == []
    assert await _question_main(session_factory, question.id) == before


async def test_cross_tenant_question_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_questions: SeededQuestions,
    mint_token: MintTokenFn,
) -> None:
    """他校的题 → 404，不写任何 region 行。"""
    other = seeded_questions.other_question

    response = await _put_regions(
        client, mint_token(), other.id,
        [{"pageNumber": 1, "bbox": _box(10.0, 10.0, 20.0, 20.0)}],
    )

    assert response.status_code == 404, response.text
    assert await _regions(session_factory, other.id) == []


async def test_more_than_eight_regions_is_422_not_truncated(
    client: AsyncClient,
    seeded_questions: SeededQuestions,
    mint_token: MintTokenFn,
) -> None:
    """超过 8 块 → 422（**不截断**，同 ``listQuestions`` 对越界 ``pageSize`` 的取舍）。"""
    question = seeded_questions.questions[0]
    regions = [
        {"pageNumber": n, "bbox": _box(1.0, 1.0, 2.0, 2.0)} for n in range(1, 10)
    ]

    response = await _put_regions(client, mint_token(), question.id, regions)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_degenerate_bbox_is_422_and_writes_nothing(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    mint_token: MintTokenFn,
) -> None:
    """width/height 为 0 的退化框 → 422，**不是**被 ``safe_extraction_box`` 静默钳成角落裁剪。

    复用 ``normalize._validated_box`` 的判据——与识题管道/窄范围重识别同一份。
    """
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    existing = await _seed_region(
        session_factory, question_id=question.id, tenant_id=tenant_id,
        page_id=seeded_pages.page_one.id, page_number=1,
        bbox=_box(1.0, 1.0, 2.0, 2.0), position=0,
    )

    response = await _put_regions(
        client, mint_token(), question.id,
        [{"pageNumber": 2, "bbox": _box(10.0, 10.0, 0.0, 20.0)}],
    )

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    rows = await _regions(session_factory, question.id)
    assert [row.id for row in rows] == [existing.id]  # 原行仍在，没有部分写


async def test_unknown_field_is_422(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    mint_token: MintTokenFn,
) -> None:
    """``extra="forbid"``：region 上多余字段 → 422，不落库。"""
    question = seeded_questions.questions[0]

    response = await _put_regions(
        client, mint_token(), question.id,
        [{"pageNumber": 1, "bbox": _box(1.0, 1.0, 2.0, 2.0), "whoops": True}],
    )

    assert response.status_code == 422, response.text
    assert await _regions(session_factory, question.id) == []


async def test_requires_auth(client: AsyncClient, seeded_questions: SeededQuestions) -> None:
    """无 token → 401（``require(Action.QUESTION_APPROVE)`` 的前置身份检查）。"""
    response = await client.put(
        f"/questions/{seeded_questions.questions[0].id}/regions",
        json={"regions": []},
    )

    assert response.status_code == 401


# ── 端到端：写框选之后 T8 的 re-extract 不再 422 ──────────────────


async def test_reextract_no_longer_422s_after_regions_are_saved(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """先把题目复原成管道产出的状态（``bbox={}``、无 region），落一次框选，再 re-extract：

    修复前 re-extract 会走"无 region 回退到 ``page_number + bbox``"分支、读到一个空框 → 422
    （每一道管道产出的题都重识别不了）。写端点把主框同步成第一个 region 之后，re-extract 用
    region 分支正常跑完 → 202，且裁剪器拿到的正是这块框选。
    """
    question = seeded_questions.questions[0]
    async with session_factory() as session:
        row = (
            await session.execute(select(Question).where(Question.id == question.id))
        ).scalar_one()
        row.page_number = 1
        row.bbox = {}  # 识题管道给图像题落的正是这个形状
        await session.commit()

    # 先证明修复前确实 422（回退到空框 + ``_validated_box`` 判不合法），且 re-extract 不做任何写。
    await _seed_profile(session_factory)
    before_profile = await client.post(
        f"/questions/{question.id}/re-extract", headers=_auth(mint_token())
    )
    assert before_profile.status_code == 422, before_profile.text
    assert before_profile.json()["code"] == "validation_failed"
    assert recording_cropper.calls == []

    # 落一块框选。
    saved = await _put_regions(
        client, mint_token(), question.id,
        [{"pageId": str(seeded_pages.page_two.id), "pageNumber": 2,
          "bbox": _box(12.5, 30.0, 40.0, 25.5)}],
    )
    assert saved.status_code == 200, saved.text

    response = await client.post(
        f"/questions/{question.id}/re-extract", headers=_auth(mint_token())
    )

    assert response.status_code == 202, response.text
    assert response.json()["agreement"] == "vision_single"
    # 裁剪走的是落库的 region（第 2 页的那块框选），不是回退的空框。
    assert recording_cropper.calls == [
        (_PAGE_BYTES, PercentBox(x=12.5, y=30.0, width=40.0, height=25.5))
    ]
    assert len(scripted_model["current"].calls) == 1
