"""``POST /questions/{id}/re-extract``：按该题当前的框选区域做一次窄范围重识别。

对应 ``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.2 末条（``POST
/questions/{id}/re-extract`` → 202、针对该题当前框选区域做一次窄范围重新识别）与
``docs/rebuild/10`` 的验收项「调整框选后可重新识别该题，结果需教师确认才保存」。

覆盖：成功路径（vision variant 行被**替换**、``agreement``/``field_diff`` 重算、
``questions`` 行每个字段逐字节不变）/ 输入用 ``question_regions`` 时逐区域裁剪、没有 region
行时退回题的 ``page_number``+``bbox`` / 有 text variant 时按 ``compare_question`` 重算
（不一致 → ``conflict``、一致 → ``both_agree``）/ 没有 text variant 时按文档有没有路径 A
结果分成 ``vision_only``（有 ``text_parse_result``）与 ``vision_single``（没有）两支 /
payload 不变也要推进 ``updated_at`` / 预检漏读已有 vision 行的并发恢复分支仍返回 202 /
跨租户 404 / 坏框选（``bbox={}``）是既有的 422 而不是静默裁角 / 模型失败 → 既有类型化错误
且 variant 行**原封不动** / 页图存储对象缺失与页图无法解码 → 都不是 500。

断言一律落到数据库状态（variant 行的四列与 ``questions`` 行的全部列），不只看状态码——
"题目没被改"这件事只有行状态能证明。模型用既有的 ``ScriptedModel`` 注入，不新造机制。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta
from typing import Any, NamedTuple
from uuid import UUID

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import (
    AnswerSource,
    ContentKind,
    ExtractionAgreement,
    ExtractionVariantSource,
    QuestionType,
)
from jianti_adapters.db.models.bank import Question, QuestionExtractionVariant, QuestionRegion
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.ingestion import Document, Page
from jianti_adapters.ingestion.cropper import PillowCropper
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import model
from jianti_api.main import app
from jianti_api.routers import questions as questions_router
from jianti_core.errors import ModelError
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.ingestion.parse_result_json import serialize_parsed_question
from jianti_domains.ingestion.ports import CropResult, PercentBox
from jianti_domains.ingestion.prompts import SYSTEM_PROMPT, page_label
from jianti_domains.ingestion.schema import ParsedQuestion
from jianti_domains.model_calls import (
    ModelCallRequest,
    ModelProfileScope,
    ModelProtocol,
    UsagePurpose,
)
from jianti_domains.ports import ModelCallResult, ModelDelta
from jianti_domains.storage_keys import Bucket, page_key
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


#: 页图字节只被 ``stat()`` + ``get_bytes()`` 读过一遍（真正的解码发生在那之后），内容无关紧要。
_PAGE_BYTES = b"\xff\xd8\xff\xe0-page-image-bytes"

#: 这道题的区域框选——0-100 百分比，刻意不用整数边界，好让"框原样透传"能被断言抓到。
_REGION_BBOX = {"x": 12.5, "y": 30.0, "width": 40.0, "height": 25.5}


# ── 假裁剪器 ────────────────────────────────────────────────


class RecordingCropper:
    """记录每次 ``crop()`` 入参、返回固定元信息的 ``ImageCropPort`` 测试替身。

    裁剪结果的宽高（640×480）与页图尺寸（1000×1400）**不同**：提示词里的 ``page_sizes``
    到底取自哪边，只有两者不同才分得清。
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

    显式 set/pop 而不是 ``monkeypatch``：``app.dependency_overrides`` 是应用级全局字典，
    漏摘会让同一个 pytest 进程里后面的测试悄悄拿到这个假裁剪器。
    """
    cropper = RecordingCropper()
    app.dependency_overrides[questions_router.cropper] = lambda: cropper
    try:
        yield cropper
    finally:
        app.dependency_overrides.pop(questions_router.cropper, None)


@pytest_asyncio.fixture(loop_scope="session")
async def real_cropper() -> Any:
    """真正的 ``PillowCropper``——只有"页图损坏"那一条需要它（假实现不解码，测不出来）。"""
    app.dependency_overrides[questions_router.cropper] = PillowCropper
    try:
        yield
    finally:
        app.dependency_overrides.pop(questions_router.cropper, None)


# ── 模型：可换牌的 ScriptedModel + 一条平台池配置 ──────────────


def _question_event(**fields: Any) -> str:
    """一条 ``question`` 事件的 JSON 文本（协议与整卷识题完全一致）。"""
    payload: dict[str, Any] = {
        "number": "1",
        "type": "single",
        "stem": "重新识别的题干",
        "options": [],
        "answer": "A",
        "analysis": "",
        "confidence": 0.93,
    }
    payload.update(fields)
    return json.dumps({"event": "question", "question": payload}, ensure_ascii=False)


def _scripted(*events: str) -> ScriptedModel:
    """按给定事件回放一份 ``ScriptedModel`` 的流。

    终帧刻意带**空** ``usage``：``record_usage_safe`` 在 ``draft.usage.is_empty`` 时直接
    返回，于是这条测试路径不会真的去写 ``usage_records``（真实实现是另一个短事务 +
    真实 PostgreSQL 连接）。计量本身由 ``tests/unit`` 的 ``MeteredModel`` 测试覆盖。
    """
    deltas = (
        *(ModelDelta(text=event) for event in events),
        ModelDelta(done=True),
    )
    return ScriptedModel(deltas=deltas)


@pytest.fixture
def scripted_model() -> Iterator[dict[str, ScriptedModel]]:
    """把 ``model`` 依赖覆盖成一个可换牌的 ``ScriptedModel``（写法照抄 test_answer_imports）。"""
    holder: dict[str, ScriptedModel] = {"current": _scripted(_question_event())}
    app.dependency_overrides[model] = lambda: holder["current"]
    yield holder
    app.dependency_overrides.pop(model, None)


async def _seed_profile(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID = PLATFORM_TENANT_ID,
    timeout_ms: int = 90_000,
) -> ModelProfile:
    """一条平台池多模态配置——``resolve_profile()`` 未指定 profile 时的第三级回退。

    ``timeout_ms`` 可调：总超时那条测试靠它把"这条 profile 为一次模型请求配置的超时"
    压到毫秒级（``ResolvedModelProfile.timeout_seconds`` 由这一列换算一次）。
    """
    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret("sk-test-secret-value", config)
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=tenant_id,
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
            timeout_ms=timeout_ms,
        )
        session.add(row)
        await session.commit()
        return row


class HangingModel:
    """``stream()`` 一直不产出任何 delta 的 ``ModelPort``——只用来钉住**总**超时。

    真实网关对"相邻两帧之间的空闲"有自己的 90 秒上界，但没有总时长上界；这个假实现连
    第一帧都不给，于是只有路由补的那层总超时能把它掐掉。
    """

    def __init__(self) -> None:
        self.calls: list[ModelCallRequest] = []

    async def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        self.calls.append(request)
        await asyncio.sleep(30)
        yield ModelDelta(done=True)  # pragma: no cover - 超时必然先触发

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:  # pragma: no cover
        raise NotImplementedError


# ── 页图与 variant 行的种子数据 ───────────────────────────────


class SeededPages(NamedTuple):
    page_one: Page
    page_two: Page


@pytest_asyncio.fixture(loop_scope="session")
async def seeded_reextract_pages(
    session_factory: SessionFactory,
    seeded_questions: SeededQuestions,
    memory_storage: InMemoryStorage,
) -> SeededPages:
    """home 文档的第 1、2 页（都带真实存储对象）——单区域与跨页两区域两条路径都要用。

    第 2 页只在"多区域"那条测试里被框到；``document.page_count`` 仍是 1（fixture 给的），
    "模型输出里的页码上界取文档真实页数与本次最大页码的较大者"这条正好被它捎带证明。
    """
    async with session_factory() as session:
        page_one = Page(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            page_number=1,
            storage_key=page_key(seeded_questions.document.id, 1, "a" * 64, "jpg"),
            width=1000,
            height=1400,
            status="ready",
        )
        page_two = Page(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            page_number=2,
            storage_key=page_key(seeded_questions.document.id, 2, "b" * 64, "jpg"),
            width=1000,
            height=1400,
            status="ready",
        )
        session.add_all([page_one, page_two])
        await session.commit()

    for row in (page_one, page_two):
        await memory_storage.put_bytes(
            row.storage_key, _PAGE_BYTES, bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
        )
    return SeededPages(page_one=page_one, page_two=page_two)


def _text_payload(**overrides: Any) -> dict[str, Any]:
    """一条 ``source=text`` variant 的 ``payload``——用生产侧同一个序列化器产出，测试种下的

    形状因此与管道真正会写的形状逐字段一致（``deserialize_parsed_question`` 读的就是它）。
    """
    base: dict[str, Any] = {
        "section_label": "",
        "number": "1",
        "type": QuestionType.SINGLE,
        "stem": "重新识别的题干",
        "options": (),
        "answer": "A",
        "analysis": "",
        "score": None,
        "page_number": 1,
        "source_pages": (),
        "images": (),
        "tags": (),
        "confidence": 0.9,
        "answer_source": None,
    }
    base.update(overrides)
    return serialize_parsed_question(ParsedQuestion(**base))


async def _seed_variant(
    session_factory: SessionFactory,
    *,
    question_id: UUID,
    tenant_id: UUID,
    source: ExtractionVariantSource,
    payload: dict[str, Any],
    agreement: ExtractionAgreement,
    field_diff: list[dict[str, Any]] | None = None,
    answer_source: AnswerSource | None = None,
) -> None:
    async with session_factory() as session:
        session.add(
            QuestionExtractionVariant(
                tenant_id=tenant_id,
                question_id=question_id,
                source=source,
                payload=payload,
                agreement=agreement,
                field_diff=field_diff,
                answer_source=answer_source,
            )
        )
        await session.commit()


async def _seed_region(
    session_factory: SessionFactory,
    *,
    question_id: UUID,
    tenant_id: UUID,
    page: Page,
    bbox: dict[str, Any],
    position: int,
) -> None:
    async with session_factory() as session:
        session.add(
            QuestionRegion(
                tenant_id=tenant_id,
                question_id=question_id,
                page_id=page.id,
                page_number=page.page_number,
                bbox=bbox,
                position=position,
            )
        )
        await session.commit()


async def _set_text_parse_result(
    session_factory: SessionFactory, *, document_id: UUID, tenant_id: UUID
) -> None:
    """给文档种一份"路径 A 跑过整卷"的 ``text_parse_result``。

    本端点只用它判断"这份文档有没有路径 A 结果"（非空即算）、不反序列化它，所以这里写的
    是一份形状合法但内容最小的 ParseResult——键名与 ``deserialize_parse_result`` 的线上
    格式对齐，内容为空数组不影响这条判据。真实形状由 08b 的整卷管道产出，本任务不复现。
    """
    async with session_factory() as session:
        document = (
            await session.execute(
                select(Document).where(
                    Document.id == document_id, Document.tenant_id == tenant_id
                )
            )
        ).scalar_one()
        document.text_parse_result = {
            "source": ExtractionVariantSource.TEXT.value,
            "contentKind": ContentKind.WITH_ANSWERS.value,
            "sections": [],
            "questions": [],
        }
        await session.commit()


# ── 读库辅助（断言全部打库）─────────────────────────────────


async def _variant_row(
    session_factory: SessionFactory, question_id: UUID, source: ExtractionVariantSource
) -> QuestionExtractionVariant | None:
    async with session_factory() as session:
        return (
            await session.execute(
                select(QuestionExtractionVariant).where(
                    QuestionExtractionVariant.question_id == question_id,
                    QuestionExtractionVariant.source == source,
                )
            )
        ).scalar_one_or_none()


async def _all_variant_rows(
    session_factory: SessionFactory, question_id: UUID
) -> list[QuestionExtractionVariant]:
    """这道题的全部 variant 行——"替换不是新增"只有行数 + 行身份能证明。"""
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(QuestionExtractionVariant)
                .where(QuestionExtractionVariant.question_id == question_id)
                .order_by(QuestionExtractionVariant.source)
            )
        ).scalars()
        return list(rows)


async def _variant_snapshot(
    session_factory: SessionFactory, question_id: UUID, source: ExtractionVariantSource
) -> dict[str, Any] | None:
    """variant 行的**全部列**（含 ``created_at``/``updated_at``）——"原封不动"要连时间戳一起比。"""
    row = await _variant_row(session_factory, question_id, source)
    if row is None:
        return None
    return {
        column.name: getattr(row, column.name)
        for column in QuestionExtractionVariant.__table__.columns
    }


async def _question_snapshot(session_factory: SessionFactory, question_id: UUID) -> dict[str, Any]:
    """``questions`` 行的**全部列**——"结果只是草稿、题目一个字段都不动"的唯一硬证据。"""
    async with session_factory() as session:
        row = (
            await session.execute(select(Question).where(Question.id == question_id))
        ).scalar_one()
        return {column.name: getattr(row, column.name) for column in Question.__table__.columns}


def _diff_fields(snapshot: dict[str, Any], other: dict[str, Any]) -> dict[str, tuple[Any, Any]]:
    return {
        key: (snapshot.get(key), other.get(key))
        for key in set(snapshot) | set(other)
        if snapshot.get(key) != other.get(key)
    }


async def _reextract(client: AsyncClient, token: str, question_id: UUID) -> Any:
    return await client.post(f"/questions/{question_id}/re-extract", headers=_auth(token))


# ── 成功路径 ────────────────────────────────────────────────


async def test_reextract_replaces_the_vision_variant_and_touches_no_question_field(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    memory_storage: InMemoryStorage,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """核心验收：vision 行被替换（payload 是新的、``field_diff`` 是刚算的），题目行逐列不变。

    种一条**不一致**的 text variant（``answer`` 从 ``B`` 改成 ``A``）——这样才有非空
    ``field_diff``，才能证明它是这一次重算出来的，而不是抄来的。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    await _seed_variant(
        session_factory,
        question_id=question.id,
        tenant_id=tenant_id,
        source=ExtractionVariantSource.TEXT,
        payload=_text_payload(answer="B", answer_source=AnswerSource.ORIGINAL),
        agreement=ExtractionAgreement.CONFLICT,
        field_diff=[{"field": "answer", "textValue": "B", "visionValue": "A", "similarity": None}],
        answer_source=AnswerSource.ORIGINAL,
    )
    scripted_model["current"] = _scripted(_question_event(stem="1. 重新识别的题干", answer="A"))

    question_before = await _question_snapshot(session_factory, question.id)
    text_before = await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.TEXT
    )

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 202, response.text
    assert response.json() == {"questionId": str(question.id), "agreement": "conflict"}

    # 输入：题目当前**没有** region 行 → 退回 questions.page_number + questions.bbox（1%×1%）。
    assert len(recording_cropper.calls) == 1
    page_bytes, box = recording_cropper.calls[0]
    assert page_bytes == _PAGE_BYTES
    assert box == PercentBox(x=0.0, y=0.0, width=1.0, height=1.0)

    # 模型调用走的是整卷识题那一份提示词 + 一次多模态流式请求。
    assert len(scripted_model["current"].calls) == 1
    call = scripted_model["current"].calls[0]
    assert call.system == SYSTEM_PROMPT
    assert call.max_output_tokens == 32_768
    assert call.meter.purpose is UsagePurpose.PAGE_EXTRACTION
    assert len(call.images) == 1
    assert call.images[0].label == page_label(1)

    vision = await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION)
    assert vision is not None
    # ``payload`` 是这次识别出的结构（``normalize_question`` 已经剥掉题号前缀）。
    assert vision.payload["stem"] == "重新识别的题干"
    assert vision.payload["answer"] == "A"
    assert vision.payload["confidence"] == 0.93
    assert vision.payload["number"] == "1"
    # ``agreement``/``field_diff``/``answer_source`` 是这次重算的。
    assert vision.agreement is ExtractionAgreement.CONFLICT
    assert vision.field_diff == [
        {"field": "answer", "textValue": "B", "visionValue": "A", "similarity": None}
    ]
    assert vision.answer_source is AnswerSource.ORIGINAL

    # text 行是未变的对照侧——payload 没被重算，比较列也就没动。
    assert await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.TEXT
    ) == text_before

    # 题目行：全部列逐字节不变（含 created_at/updated_at）。
    assert _diff_fields(question_before, await _question_snapshot(session_factory, question.id)) == {}


async def test_reextract_recomputes_agreement_and_replaces_instead_of_inserting(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """两道钉子：旧结论不被沿用（重算）、vision 行只有一行（替换不是新增）。

    种一条**过期的** vision 行（``conflict``）+ 一条与新结果**一致**的 text 行；重识别之后
    ``agreement`` 必须是 ``both_agree``、``field_diff`` 必须清成 ``None``。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[1]
    tenant_id = seeded_teacher.home_tenant.id
    await _seed_variant(
        session_factory,
        question_id=question.id,
        tenant_id=tenant_id,
        source=ExtractionVariantSource.VISION,
        payload=_text_payload(stem="旧结论", answer="B"),
        agreement=ExtractionAgreement.CONFLICT,
        field_diff=[{"field": "answer", "textValue": "B", "visionValue": "A", "similarity": None}],
    )
    await _seed_variant(
        session_factory,
        question_id=question.id,
        tenant_id=tenant_id,
        source=ExtractionVariantSource.TEXT,
        payload=_text_payload(answer_source=AnswerSource.ORIGINAL),
        agreement=ExtractionAgreement.BOTH_AGREE,
        answer_source=AnswerSource.ORIGINAL,
    )

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 202, response.text
    assert response.json()["agreement"] == "both_agree"

    rows = await _all_variant_rows(session_factory, question.id)
    # 一题一路仍然只有一行 vision——替换语义（``UniqueConstraint(question_id, source)`` 下
    # "新增"根本插不进去，这里钉的是"更新到了原来那一行"）。
    assert len(rows) == 2
    assert {row.source for row in rows} == {
        ExtractionVariantSource.VISION,
        ExtractionVariantSource.TEXT,
    }
    vision = next(row for row in rows if row.source is ExtractionVariantSource.VISION)
    assert vision.payload["stem"] == "重新识别的题干"
    assert vision.agreement is ExtractionAgreement.BOTH_AGREE
    assert vision.field_diff is None
    assert vision.answer_source is AnswerSource.ORIGINAL


async def test_reextract_recovers_when_the_precheck_misses_an_existing_vision_row(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发恢复分支：预检说"没有 vision 行"，写下去却撞上唯一约束——回滚 SAVEPOINT、重查、
    改走更新，端点仍返回 202，行带着本次的 payload。

    这个分支窄到只有真实并发才触发，所以用 monkeypatch 把"预检漏了一次"钉死：第一次查
    ``source=vision`` 的行时返回 ``None``（装作并发窗口里的一次陈旧读），让随后的写入撞上
    已经存在的那一行；``except`` 里的重查交回真实查询，于是走更新分支。种下的旧行带一个
    可辨认的旧 payload，最终必须被本次结果覆盖——**不是** ``ResourceClosedError`` 造成的
    未类型化 500（修复前正是如此：``except`` 分支回滚 SAVEPOINT 后仍落到函数末尾的
    ``nested.commit()``）。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    await _seed_variant(
        session_factory,
        question_id=question.id,
        tenant_id=seeded_teacher.home_tenant.id,
        source=ExtractionVariantSource.VISION,
        payload=_text_payload(stem="并发窗口里的旧行", answer="B"),
        agreement=ExtractionAgreement.CONFLICT,
    )
    scripted_model["current"] = _scripted(_question_event(stem="并发后重识别的题干", answer="A"))

    real_load_variant = questions_router._load_variant
    precheck = {"missed": False}

    async def flaky_load_variant(
        session: AsyncSession,
        ctx: Any,
        *,
        question_id: UUID,
        source: ExtractionVariantSource,
    ) -> QuestionExtractionVariant | None:
        if source is ExtractionVariantSource.VISION and not precheck["missed"]:
            precheck["missed"] = True
            return None
        return await real_load_variant(session, ctx, question_id=question_id, source=source)

    monkeypatch.setattr(questions_router, "_load_variant", flaky_load_variant)

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 202, response.text
    assert response.json()["agreement"] == "vision_single"
    assert precheck["missed"] is True  # 恢复分支确实被走到了

    vision = await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION)
    assert vision is not None
    assert vision.payload["stem"] == "并发后重识别的题干"
    assert vision.payload["answer"] == "A"
    # 替换不是新增：恢复分支里也没有多出第二行 vision。
    rows = await _all_variant_rows(session_factory, question.id)
    assert [row.source for row in rows] == [ExtractionVariantSource.VISION]


async def test_reextract_of_an_identical_payload_still_bumps_updated_at(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """payload 与旧行逐字段相同时，重识别仍必须推进 ``updated_at``。

    仓储的 ``on_conflict_do_update`` 每次都 ``set_ updated_at``；ORM 这条重写若在 payload
    没变时不给对象制造任何脏属性，SQLAlchemy 不会发出 UPDATE，时间戳就停在上一版——同一个
    动作在两条写路径上留下不同的时间读出。这里先把行"定格"在一小时前，再跑一次**完全相同**
    的重识别，断言时间戳不再是那个定格值。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]

    first = await _reextract(client, mint_token(), question.id)
    assert first.status_code == 202, first.text

    frozen = now() - timedelta(hours=1)
    async with session_factory() as session:
        await session.execute(
            update(QuestionExtractionVariant)
            .where(
                QuestionExtractionVariant.question_id == question.id,
                QuestionExtractionVariant.source == ExtractionVariantSource.VISION,
            )
            .values(updated_at=frozen)
        )
        await session.commit()
    rewound = await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.VISION
    )
    assert rewound is not None

    second = await _reextract(client, mint_token(), question.id)

    assert second.status_code == 202, second.text
    # 前提：两次识别的输入完全一样 → 响应与 payload 逐字段相同（不同就证明不了"没变也推进"）。
    assert first.json() == second.json()
    vision = await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION)
    assert vision is not None
    assert vision.payload == rewound["payload"]
    assert vision.updated_at != rewound["updated_at"]


async def test_reextract_without_a_text_variant_is_vision_single(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """文档**没有** ``text_parse_result``（整卷降级、压根没有路径 A）+ 没有 text variant 行
    → ``vision_single``（只有视觉一条路）。

    与下面 ``test_image_only_question_on_a_text_parsed_document_is_vision_only`` 成对：同样
    是"没有 text variant 行"，唯一差别是文档有没有路径 A 结果，结论必须不同。判据不是
    "有没有 text variant 行"这一件事。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[2]

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 202, response.text
    assert response.json()["agreement"] == "vision_single"
    vision = await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION)
    assert vision is not None
    assert vision.agreement is ExtractionAgreement.VISION_SINGLE
    assert vision.field_diff is None
    assert vision.answer_source is None


async def test_image_only_question_on_a_text_parsed_document_is_vision_only(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """图像题（没有 text variant 行）落在**有** ``text_parse_result`` 的文档上 → ``vision_only``。

    这正是"路径 A 跑过整卷、却没捕捉到这道题"的那一类（``_handle_extra``；图像题的题干与
    选项全在图上，文字层题数少于视觉题数时被漏掉的就是它，也是教师来重识别最常见的对象）。
    与上面那例的唯一差别是文档带不带路径 A 结果。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[2]
    await _set_text_parse_result(
        session_factory,
        document_id=seeded_questions.document.id,
        tenant_id=seeded_teacher.home_tenant.id,
    )

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 202, response.text
    assert response.json()["agreement"] == "vision_only"
    vision = await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION)
    assert vision is not None
    assert vision.agreement is ExtractionAgreement.VISION_ONLY
    assert vision.field_diff is None
    assert vision.answer_source is None


async def test_regions_drive_the_crops_in_position_order(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """有 ``question_regions`` 行时按它裁（而不是退回 ``questions.bbox``），顺序是 ``position``。

    两区域故意**跨页**（第 2 页排在前），于是模型收到的两张图各自带着自己的真实页码标签，
    提示词里的页数则是图片张数——两个 ``page_count`` 不是同一个东西。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    tenant_id = seeded_teacher.home_tenant.id
    pages = seeded_reextract_pages
    await _seed_region(
        session_factory,
        question_id=question.id,
        tenant_id=tenant_id,
        page=pages.page_two,
        bbox={"x": 5.0, "y": 10.0, "width": 20.0, "height": 30.0},
        position=0,
    )
    await _seed_region(
        session_factory,
        question_id=question.id,
        tenant_id=tenant_id,
        page=pages.page_one,
        bbox=_REGION_BBOX,
        position=1,
    )

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 202, response.text
    assert [(page_bytes, box) for page_bytes, box in recording_cropper.calls] == [
        (_PAGE_BYTES, PercentBox(x=5.0, y=10.0, width=20.0, height=30.0)),
        (_PAGE_BYTES, PercentBox(x=12.5, y=30.0, width=40.0, height=25.5)),
    ]
    call = scripted_model["current"].calls[0]
    assert [image.label for image in call.images] == [page_label(2), page_label(1)]
    assert call.text.startswith("文件：示例试卷。这是同一份试卷完整的 2 页。")
    assert "第2页 640×480" in call.text
    assert "第1页 640×480" in call.text


# ── 失败路径：一律类型化错误 + 没有任何部分写 ────────────────────


async def test_invalid_bbox_is_a_typed_error_not_a_silent_corner_crop(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """``questions.bbox`` 是空对象（管道给图像题落的正是这个形状）→ 422 ``validation_failed``，
    **不是**静默裁出 ``safe_extraction_box`` 的 10%×10% 默认角、把一次错误识别当作成功。

    ``safe_extraction_box`` 对缺失字段有默认值，所以必须先过 ``_validated_box`` 再调用；
    这里断言到"没碰裁剪器、没调模型、没写 variant 行"——一个坏框选连一次存储/模型开销都不该花。
    """
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id == question.id).values(bbox={})
        )
        await session.commit()

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert recording_cropper.calls == []
    assert len(scripted_model["current"].calls) == 0
    assert await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION) is None


async def test_model_failure_leaves_the_existing_variant_row_untouched(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """模型失败 → 既有的 typed 502，且原来那条 vision 行**每个列**（含时间戳）没动过。"""
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    await _seed_variant(
        session_factory,
        question_id=question.id,
        tenant_id=seeded_teacher.home_tenant.id,
        source=ExtractionVariantSource.VISION,
        payload=_text_payload(stem="上一版", answer="C"),
        agreement=ExtractionAgreement.CONFLICT,
        field_diff=[{"field": "answer", "textValue": "C", "visionValue": "A", "similarity": None}],
        answer_source=AnswerSource.INFERRED,
    )
    before = await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.VISION
    )
    question_before = await _question_snapshot(session_factory, question.id)
    scripted_model["current"] = ScriptedModel(raises=ModelError("上游炸了"))

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 502, response.text
    assert response.json()["code"] == "model_error"
    assert await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.VISION
    ) == before
    assert _diff_fields(question_before, await _question_snapshot(session_factory, question.id)) == {}


async def test_hanging_stream_is_a_total_timeout_and_writes_nothing(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    mint_token: MintTokenFn,
) -> None:
    """一个一直不吐 token 的流被**总**超时掐掉 → ``model_timeout``（不是 ``stream_idle_timeout``）。

    ``profile.timeout_ms`` 压到 10ms；模型要睡 30 秒。等到的错误码必须是 504
    ``model_timeout``——``stream_idle_timeout`` 那个 code 说的是"对端卡住了"，与"我们主动
    掐断一个太长的请求"是两回事（见 ``_run_reextraction_stream`` 的说明）。原来的 vision 行
    仍然一字未动。
    """
    await _seed_profile(session_factory, timeout_ms=10)
    question = seeded_questions.questions[0]
    await _seed_variant(
        session_factory,
        question_id=question.id,
        tenant_id=seeded_teacher.home_tenant.id,
        source=ExtractionVariantSource.VISION,
        payload=_text_payload(stem="上一版"),
        agreement=ExtractionAgreement.VISION_SINGLE,
    )
    before = await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.VISION
    )
    app.dependency_overrides[model] = lambda: HangingModel()
    try:
        response = await _reextract(client, mint_token(), question.id)
    finally:
        app.dependency_overrides.pop(model, None)

    assert response.status_code == 504, response.text
    assert response.json()["code"] == "model_timeout"
    assert await _variant_snapshot(
        session_factory, question.id, ExtractionVariantSource.VISION
    ) == before


async def test_missing_page_object_is_a_typed_error_not_a_500(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    memory_storage: InMemoryStorage,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """页行在、存储对象不在 → ``storage_object_missing``（409），不是 500，也不写库、不调模型。"""
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    await memory_storage.delete(
        seeded_reextract_pages.page_one.storage_key, bucket=Bucket.DOCUMENTS
    )

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "storage_object_missing"
    assert await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION) is None
    assert len(scripted_model["current"].calls) == 0


async def test_undecodable_page_image_is_image_undecodable(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    memory_storage: InMemoryStorage,
    real_cropper: None,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """页图字节损坏（``PIL.UnidentifiedImageError`` 是 ``OSError``）→ 422 而不是 500。"""
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]
    await memory_storage.put_bytes(
        seeded_reextract_pages.page_one.storage_key,
        b"this-is-not-an-image",
        bucket=Bucket.DOCUMENTS,
        content_type="image/jpeg",
    )

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "image_undecodable"
    assert await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION) is None
    assert len(scripted_model["current"].calls) == 0


async def test_page_row_missing_is_404(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """题目指向的页在这份文档里根本不存在（没有 seed 任何 pages 行）→ 404，不是 500。"""
    await _seed_profile(session_factory)
    question = seeded_questions.questions[0]

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 404, response.text
    assert await _variant_row(session_factory, question.id, ExtractionVariantSource.VISION) is None


async def test_cross_tenant_question_is_404_and_writes_nothing(
    client: AsyncClient,
    session_factory: SessionFactory,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """跨租户（他校的题）→ 404，不裁剪、不调模型、不写任何 variant 行。"""
    await _seed_profile(session_factory)
    other = seeded_questions.other_question

    response = await _reextract(client, mint_token(), other.id)

    assert response.status_code == 404, response.text
    assert recording_cropper.calls == []
    assert len(scripted_model["current"].calls) == 0
    assert await _variant_row(session_factory, other.id, ExtractionVariantSource.VISION) is None


async def test_missing_model_configuration_is_model_not_configured(
    client: AsyncClient,
    seeded_questions: SeededQuestions,
    seeded_reextract_pages: SeededPages,
    recording_cropper: RecordingCropper,
    scripted_model: dict[str, ScriptedModel],
    mint_token: MintTokenFn,
) -> None:
    """没配模型 → 既有的 ``model_not_configured``（409），且在读任何页图之前就拒绝。"""
    question = seeded_questions.questions[0]

    response = await _reextract(client, mint_token(), question.id)

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "model_not_configured"
    assert recording_cropper.calls == []


async def test_requires_auth(client: AsyncClient, seeded_questions: SeededQuestions) -> None:
    """无 token → 401（``require(Action.QUESTION_APPROVE)`` 的前置身份检查）。"""
    response = await client.post(f"/questions/{seeded_questions.questions[0].id}/re-extract")

    assert response.status_code == 401
