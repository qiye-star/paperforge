"""``POST /questions/{id}/variations`` 与两个运行读端点（docs/rebuild/11 Task 9，§4.1/§4.2/§4.3）。

覆盖 §4.3 的每一条错误分支（前置校验八种 ``reason``、幂等冲突四种状态、审校拒绝、检查点 ②、
跨租户 404、参数越界 422）、R15（命题 / 审校模型可选、别人的个人配置 404）、R17（GET 顺带清僵尸）、
R20（非主版本换成主版本、生成期间主版本被自动换掉不算原题变更）、R25（文档不是 ``complete`` 即
``not_approved``）。

模型用 ``ScriptedModel`` 覆盖 ``scoped_model`` 依赖（写法照 ``test_question_reextract.py``）；「生成期间原题
被改」用一个包装 ``ModelPort``：第一次 ``complete()`` 时先用**独立 session** 改库并提交，再把调用交给
里面的 ``ScriptedModel``。真正的多连接并发（同键双发）在
``tests/integration/test_variation_idempotency.py``。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Sequence
from dataclasses import dataclass
from datetime import timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi.routing import APIRoute
from httpx import AsyncClient, Response
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.bank import variation_service
from jianti_adapters.bank.question_groups import enter_bank_for_document
from jianti_adapters.bank.snapshots import load_variation_source
from jianti_adapters.bank.variation_service import (
    STALE_RUN_ERROR_CODE,
    StartVariationRequest,
    start_variation_run,
    sweep_stale_runs,
)
from jianti_adapters.db.enums import (
    AnswerStatus,
    AssetKind,
    AssetRole,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    VariationCandidateStatus,
    VariationDiagramMode,
    VariationQualityMode,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import (
    MaterialAsset,
    Question,
    QuestionAsset,
    QuestionMaterial,
    QuestionMergeGroup,
    TagCatalog,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.metered import MeteredModel
from jianti_adapters.models.repository import ScopedQuotaRepository, ScopedUsageRepository
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import model, scoped_model
from jianti_api.main import app
from jianti_api.routers import variations as variations_router
from jianti_core.time import now
from jianti_core.types import PLATFORM_TENANT_ID, Role, TenantContext
from jianti_domains.bank.variation_hash import variation_source_hash
from jianti_domains.bank.variations import VariationParams
from jianti_domains.model_calls import ModelCallRequest, ModelProfileScope, ModelProtocol, TokenUsage
from jianti_domains.ports import ModelCallResult, ModelDelta
from jianti_domains.storage_keys import Bucket, crop_key, original_key
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

#: 题干要够长（10f 指纹 ``MIN_STEM_CHARS``），合并组那几条测试要靠它算出同一个指纹。
_STEM = "已知 x + 1 = 3，求 x 的值是多少？"
_OPTIONS = [{"key": "A", "content": "1"}, {"key": "B", "content": "2"}]
_BBOX = {"x": 0.0, "y": 0.0, "width": 100.0, "height": 100.0}
_DIAGRAM = {
    "version": 1,
    "kind": "geometry",
    "altText": "数轴上的点 A",
    "elements": [{"type": "point", "at": [100, 100], "label": "A"}],
}
_STALE_ERROR = "生成进程意外中断，请重新发起"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _key() -> str:
    """32 位十六进制，满足 ``^[A-Za-z0-9_-]{16,100}$``。"""
    return uuid4().hex


# ── 模型脚本 ──────────────────────────────────────────────────────────────


def _variation(stem: str, **overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "single",
        "stem": stem,
        "options": [{"key": "A", "content": "3"}, {"key": "B", "content": "4"}],
        "answer": "B",
        "analysis": "移项计算即可。",
        "tags": [],
        "changeNote": "改变数值",
    }
    payload.update(overrides)
    return payload


_V1 = _variation("已知 x + 2 = 6，求 x 的值是多少？", diagram=_DIAGRAM)
_V2 = _variation("已知 x + 5 = 9，求 x 的值是多少？")
_V2_REVISED = _variation("已知 x + 5 = 9，则 x 等于多少？")
#: 题型与原题（single）不一致 → 规则层淘汰，``rejectedCandidateCount`` 因此是 1。
_V_BAD = _variation("已知 x + 7 = 9，求 x 的值是多少？", type="multiple")


def _result(payload: dict[str, Any]) -> ModelCallResult:
    return ModelCallResult(
        text=json.dumps(payload, ensure_ascii=False), usage=TokenUsage(), profile_id=uuid4(), model="m"
    )


def _generation(*variations: dict[str, Any]) -> ModelCallResult:
    return _result({"variations": list(variations)})


def _review(*entries: dict[str, Any]) -> ModelCallResult:
    return _result({"reviews": list(entries)})


def _verdict(
    index: int, final: dict[str, Any], *, score: int = 90, verdict: str = "pass", issues: Sequence[str] = ()
) -> dict[str, Any]:
    return {
        "index": index,
        "verdict": verdict,
        "score": score,
        "issues": list(issues),
        "finalVariation": final,
    }


def _reviewed_script() -> list[ModelCallResult]:
    """count = 2：命题返回 3 道（第 3 道题型不对被淘汰），审校一道通过、一道修订。"""
    return [
        _generation(_V1, _V2, _V_BAD),
        _review(
            _verdict(1, _V1, score=92),
            _verdict(2, _V2_REVISED, score=81, verdict="revise", issues=["题干表述更清楚"]),
        ),
    ]


def _quick_script() -> list[ModelCallResult]:
    return [_generation(_V1, _V2)]


class _HookedModel:
    """第 ``on_call`` 次（默认第一次）``complete()`` 之前先跑 ``hook``（用独立 session 改库并提交），

    再交给里面的 ``ScriptedModel``。
    """

    def __init__(
        self, inner: ScriptedModel, hook: Callable[[], Awaitable[None]], *, on_call: int = 1
    ) -> None:
        self._inner = inner
        self._hook = hook
        self._on_call = on_call
        self._seen = 0

    @property
    def calls(self) -> Sequence[ModelCallRequest]:
        return self._inner.calls

    def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        return self._inner.stream(request)

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:
        self._seen += 1
        if self._seen == self._on_call:
            await self._hook()
        return await self._inner.complete(request)


@pytest.fixture
def scripted() -> Iterator[dict[str, Any]]:
    """``scoped_model`` 依赖（变式端点用它，不用 ``model``）换成 ``holder["current"]``（测试里随时换牌）。

    默认是一份 reviewed 脚本。
    """
    holder: dict[str, Any] = {"current": ScriptedModel(results=_reviewed_script())}
    app.dependency_overrides[scoped_model] = lambda: holder["current"]
    yield holder
    app.dependency_overrides.pop(scoped_model, None)


# ── 种子数据 ──────────────────────────────────────────────────────────────


async def _seed_profile(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID = PLATFORM_TENANT_ID,
    scope: ModelProfileScope = ModelProfileScope.PLATFORM,
    display_name: str = "平台模型",
    created_by: UUID | None = None,
    is_multimodal: bool = True,
) -> ModelProfile:
    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret("sk-test-secret-value", config)
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=tenant_id,
            display_name=display_name,
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            scope=scope,
            base_url="https://example.com/v1",
            model="claude",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***alue",
            enabled=True,
            is_multimodal=is_multimodal,
            created_by=created_by,
        )
        session.add(row)
        await session.commit()
        return row


@dataclass(frozen=True)
class _Source:
    document: Document
    section: DocumentSection
    question: Question


async def _seed_source(
    session_factory: SessionFactory,
    teacher: SeededTeacher,
    *,
    tenant_id: UUID | None = None,
    document_name: str = "示例试卷",
    document_status: DocumentStatus = DocumentStatus.COMPLETE,
    **question_fields: Any,
) -> _Source:
    """一份文档 + 一节 + 一道默认「在题库里、可以生成变式」的题；``question_fields`` 覆盖题目的列。"""
    tenant = tenant_id or teacher.home_tenant.id
    async with session_factory() as session:
        document = Document(
            tenant_id=tenant,
            created_by=teacher.user.id,
            name=document_name,
            mime_type="application/pdf",
            page_count=1,
            status=document_status,
            subject="数学",
            grade="初二",
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(tenant_id=tenant, document_id=document.id, ordinal=1, label="第一部分")
        session.add(section)
        await session.flush()
        values: dict[str, Any] = {
            "tenant_id": tenant,
            "document_id": document.id,
            "section_id": section.id,
            "created_by": teacher.user.id,
            "number": "1",
            "type": QuestionType.SINGLE,
            "stem": _STEM,
            "options": _OPTIONS,
            "answer": "B",
            "analysis": "移项得 x = 2。",
            "page_number": 1,
            "bbox": _BBOX,
            "status": QuestionStatus.APPROVED,
            "needs_human_review": False,
        }
        values.update(question_fields)
        question = Question(**values)
        session.add(question)
        await session.commit()
        return _Source(document=document, section=section, question=question)


async def _seed_run(
    session_factory: SessionFactory,
    *,
    tenant_id: UUID,
    key: str,
    status: VariationRunStatus,
    error: str | None = None,
    updated_at_offset: timedelta = timedelta(0),
) -> VariationRun:
    moment = now() - updated_at_offset
    async with session_factory() as session:
        run = VariationRun(
            tenant_id=tenant_id,
            source_snapshot_hash="0" * 64,
            idempotency_key=key,
            requested_count=1,
            difficulty="similar",
            status=status,
            error=error,
            result_json={"stage_history": [{"stage": "generating", "at": moment.isoformat()}]},
            created_at=moment,
            updated_at=moment,
        )
        session.add(run)
        await session.commit()
        return run


def _body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "count": 2,
        "difficulty": "similar",
        "focus": "",
        "instructions": "",
        "qualityMode": "reviewed",
        "diagramMode": "auto",
        "idempotencyKey": _key(),
    }
    body.update(overrides)
    return body


async def _generate(client: AsyncClient, token: str, question_id: UUID, **overrides: Any) -> Response:
    return await client.post(
        f"/questions/{question_id}/variations", json=_body(**overrides), headers=_auth(token)
    )


async def _count(session_factory: SessionFactory, entity: type[Any]) -> int:
    async with session_factory() as session:
        return int((await session.execute(select(func.count()).select_from(entity))).scalar_one())


async def _load_run(session_factory: SessionFactory, run_id: str | UUID) -> VariationRun:
    async with session_factory() as session:
        run = await session.get(VariationRun, UUID(str(run_id)))
        assert run is not None
        return run


# ── 成功路径 ──────────────────────────────────────────────────────────────


async def test_reviewed_generation_persists_candidates_and_traces_every_stage(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    profile = await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["status"] == "awaiting_teacher"
    assert body["cached"] is False
    assert body["sourceQuestionId"] == str(source.question.id)
    assert (body["qualityMode"], body["diagramMode"], body["difficulty"], body["requestedCount"]) == (
        "reviewed",
        "auto",
        "similar",
        2,
    )
    assert body["error"] is None and body["errorCode"] is None
    assert body["completedAt"] is not None

    workflow = body["workflow"]
    assert [entry["stage"] for entry in workflow["stageHistory"]] == ["generating", "validating", "reviewing"]
    assert workflow["rejectedCandidateCount"] == 1
    assert len(workflow["rejectedReasons"]) == 1 and workflow["rejectedReasons"][0].startswith("候选 3")
    counts = (workflow["passed"], workflow["revised"], workflow["rulesPassed"], workflow["diagrams"])
    assert counts == (1, 1, 0, 1)
    assert workflow["generator"] == "平台模型"
    assert workflow["generatorProfileId"] == str(profile.id)
    # 没指定审校模型：审校走命题同一配置（R15）。
    assert workflow["reviewer"] == "平台模型"
    assert workflow["reviewerProfileId"] == str(profile.id)
    assert workflow["acceptedCandidateIds"] == []

    candidates = body["candidates"]
    assert [c["ordinal"] for c in candidates] == [1, 2]
    assert all(c["status"] == "awaiting_teacher" for c in candidates)
    assert candidates[0]["question"]["stem"] == _V1["stem"]
    assert candidates[0]["question"]["changeNote"] == "改变数值"
    assert candidates[0]["question"]["diagram"]["altText"] == _DIAGRAM["altText"]
    assert candidates[0]["diagramPreviewUrl"].startswith("data:image/png;base64,")
    assert candidates[0]["review"] == {
        "mode": "multi_agent",
        "status": "passed",
        "score": 92,
        "issues": [],
        "reviewer": "平台模型",
    }
    assert candidates[1]["question"]["stem"] == _V2_REVISED["stem"]
    assert candidates[1]["diagramPreviewUrl"] is None
    assert candidates[1]["review"]["status"] == "revised"
    assert candidates[1]["review"]["issues"] == ["题干表述更清楚"]

    # 两次调用：命题 0.35 / 审校 0，同一条配置，计量挂在原题文档上。
    calls = scripted["current"].calls
    assert len(calls) == 2
    assert calls[0].temperature == 0.35 and calls[1].temperature == 0.0
    assert calls[1].profile.profile_id == profile.id
    assert calls[0].meter.document_id == source.document.id
    assert calls[0].images == ()

    async with session_factory() as session:
        rows = (
            (
                await session.execute(
                    select(VariationCandidate)
                    .where(VariationCandidate.run_id == UUID(body["runId"]))
                    .order_by(VariationCandidate.ordinal)
                )
            )
            .scalars()
            .all()
        )
        run = await session.get(VariationRun, UUID(body["runId"]))
        snapshot = await load_variation_source(
            session, tenant_id=seeded_teacher.home_tenant.id, question_id=source.question.id
        )
    assert [row.status for row in rows] == [VariationCandidateStatus.AWAITING_TEACHER] * 2
    assert rows[0].tenant_id == seeded_teacher.home_tenant.id
    assert list(rows[0].content_json) == [
        "type",
        "stem",
        "options",
        "answer",
        "analysis",
        "tags",
        "changeNote",
        "diagram",
    ]
    assert run is not None and snapshot is not None
    assert run.status is VariationRunStatus.AWAITING_TEACHER
    assert run.created_by == seeded_teacher.user.id
    assert run.source_snapshot_hash == variation_source_hash(snapshot.snapshot)
    assert run.generator_profile_id == profile.id
    assert run.completed_at is not None


async def test_quick_mode_calls_the_model_once_and_skips_review(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    scripted["current"] = ScriptedModel(results=_quick_script())

    response = await _generate(client, mint_token(), source.question.id, qualityMode="quick")

    assert response.status_code == 201, response.text
    body = response.json()
    assert len(scripted["current"].calls) == 1
    assert [entry["stage"] for entry in body["workflow"]["stageHistory"]] == ["generating", "validating"]
    assert body["workflow"]["reviewer"] is None and body["workflow"]["reviewerProfileId"] is None
    assert body["workflow"]["rulesPassed"] == 2
    assert [c["review"]["status"] for c in body["candidates"]] == ["rules_passed", "rules_passed"]
    assert all(c["review"]["mode"] == "rules" and c["review"]["score"] is None for c in body["candidates"])


async def test_quick_mode_ignores_a_requested_reviewer_profile(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
    scripted: dict[str, Any],
) -> None:
    """quick 模式根本不审校——请求里带的审校配置（哪怕是别人的个人配置）不参与选择，也就不 404。"""
    await _seed_profile(session_factory)
    foreign = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        display_name="别人的模型",
        created_by=seeded_second_teacher.id,
    )
    source = await _seed_source(session_factory, seeded_teacher)
    scripted["current"] = ScriptedModel(results=_quick_script())

    response = await _generate(
        client, mint_token(), source.question.id, qualityMode="quick", reviewerProfileId=str(foreign.id)
    )

    assert response.status_code == 201, response.text


async def test_requested_generator_and_reviewer_profiles_are_used(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    generator = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.TENANT,
        display_name="学校命题模型",
    )
    reviewer = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        display_name="我的审校模型",
        created_by=seeded_teacher.user.id,
    )
    source = await _seed_source(session_factory, seeded_teacher)

    response = await _generate(
        client,
        mint_token(),
        source.question.id,
        generatorProfileId=str(generator.id),
        reviewerProfileId=str(reviewer.id),
    )

    assert response.status_code == 201, response.text
    calls = scripted["current"].calls
    assert calls[0].profile.profile_id == generator.id
    assert calls[1].profile.profile_id == reviewer.id
    workflow = response.json()["workflow"]
    assert (workflow["generator"], workflow["reviewer"]) == ("学校命题模型", "我的审校模型")
    assert workflow["reviewerProfileId"] == str(reviewer.id)
    run = await _load_run(session_factory, response.json()["runId"])
    assert (run.generator_profile_id, run.reviewer_profile_id) == (generator.id, reviewer.id)


@pytest.mark.parametrize("field", ["generatorProfileId", "reviewerProfileId"])
async def test_another_teachers_personal_profile_is_not_found(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_second_teacher: Any,
    scripted: dict[str, Any],
    field: str,
) -> None:
    await _seed_profile(session_factory)
    foreign = await _seed_profile(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        scope=ModelProfileScope.PERSONAL,
        display_name="别人的模型",
        created_by=seeded_second_teacher.id,
    )
    source = await _seed_source(session_factory, seeded_teacher)

    response = await _generate(client, mint_token(), source.question.id, **{field: str(foreign.id)})

    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert scripted["current"].calls == ()
    assert await _count(session_factory, VariationRun) == 0


async def test_allowed_tags_come_from_presets_and_the_tenants_catalog_for_this_stage(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """``allowed_tags_for``：学段 = ``stage_from_grade(文档年级)``（初二 → middle），自定义目录只取

    同学科同学段。
    """
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    tenant_id = seeded_teacher.home_tenant.id
    async with session_factory() as session:
        session.add_all(
            [
                TagCatalog(tenant_id=tenant_id, subject="数学", stage="middle", name="自定义初中标签"),
                TagCatalog(tenant_id=tenant_id, subject="数学", stage="high", name="自定义高中标签"),
            ]
        )
        await session.commit()
    first = _variation(_V1["stem"], tags=["自定义初中标签"])
    second = _variation(_V2["stem"], tags=["自定义高中标签"])
    scripted["current"] = ScriptedModel(results=[_generation(first, second)])

    response = await _generate(client, mint_token(), source.question.id, qualityMode="quick")

    assert response.status_code == 201, response.text
    prompt = scripted["current"].calls[0].text
    assert "自定义初中标签" in prompt
    assert "自定义高中标签" not in prompt
    tags = [c["question"]["tags"] for c in response.json()["candidates"]]
    assert tags == [["自定义初中标签"], []]


async def test_question_and_material_images_are_sent_to_both_agents(
    client: AsyncClient,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """R9：题面图 + 材料图喂给模型、答案图不喂；有图时两次调用带同一组图，``has_images`` 进提示词。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    tenant_id = seeded_teacher.home_tenant.id
    question_key = crop_key(source.document.id, source.question.id, uuid4())
    answer_key = crop_key(source.document.id, source.question.id, uuid4())
    material_key = crop_key(source.document.id, source.question.id, uuid4())
    for key in (question_key, answer_key, material_key):
        await memory_storage.put_bytes(
            key, b"\xff\xd8image", bucket=Bucket.DOCUMENTS, content_type="image/jpeg"
        )
    async with session_factory() as session:
        material = QuestionMaterial(
            tenant_id=tenant_id,
            document_id=source.document.id,
            section_id=source.section.id,
            content="阅读材料正文",
            page_number=1,
            regions=[],
        )
        session.add(material)
        await session.flush()
        await session.execute(
            update(Question).where(Question.id == source.question.id).values(material_id=material.id)
        )
        session.add_all(
            [
                QuestionAsset(
                    tenant_id=tenant_id,
                    question_id=source.question.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.QUESTION,
                    crop_key=question_key,
                    bbox=_BBOX,
                    position=0,
                ),
                QuestionAsset(
                    tenant_id=tenant_id,
                    question_id=source.question.id,
                    kind=AssetKind.FIGURE,
                    role=AssetRole.ANSWER,
                    crop_key=answer_key,
                    bbox=_BBOX,
                    position=1,
                ),
                MaterialAsset(
                    tenant_id=tenant_id,
                    material_id=material.id,
                    storage_key=material_key,
                    page_number=1,
                    bbox=_BBOX,
                    position=0,
                ),
            ]
        )
        await session.commit()

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 201, response.text
    first, second = scripted["current"].calls
    assert [image.media_type for image in first.images] == ["image/jpeg", "image/jpeg"]
    assert first.images == second.images
    assert first.images[0].label == "下面是原试卷第 1 页："
    assert "阅读材料正文" in first.text


# ── 前置校验（§4.3 ``variation_source_ineligible``）─────────────────────────


@pytest.mark.parametrize(
    ("fields", "reason"),
    [
        ({"status": QuestionStatus.PENDING}, "not_approved"),
        ({"document_status": DocumentStatus.REVIEWING}, "not_approved"),
        ({"needs_human_review": True}, "needs_review"),
        ({"needs_human_review": None}, "needs_review"),
        ({"variation_kind": "similar:改变数值"}, "is_variation"),
        ({"parent_external_id": "pkg-question-1"}, "is_variation"),
        ({"answer_status": AnswerStatus.MISSING, "answer": ""}, "answer_missing"),
    ],
)
async def test_ineligible_source_is_rejected_with_its_reason(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    fields: dict[str, Any],
    reason: str,
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher, **fields)

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 409, response.text
    problem = response.json()
    assert problem["code"] == "variation_source_ineligible"
    assert problem["extra"]["reason"] == reason
    assert scripted["current"].calls == ()
    assert await _count(session_factory, VariationRun) == 0


async def _add_question_asset(
    session_factory: SessionFactory, source: _Source, *, key: str | None, position: int
) -> None:
    async with session_factory() as session:
        session.add(
            QuestionAsset(
                tenant_id=source.question.tenant_id,
                question_id=source.question.id,
                kind=AssetKind.FIGURE,
                role=AssetRole.QUESTION,
                crop_key=key,
                bbox=_BBOX,
                position=position,
            )
        )
        await session.commit()


async def test_more_than_four_images_is_too_many(
    client: AsyncClient,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    for position in range(5):
        key = crop_key(source.document.id, source.question.id, uuid4())
        await memory_storage.put_bytes(key, b"\xff\xd8x", bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
        await _add_question_asset(session_factory, source, key=key, position=position)

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 409, response.text
    assert response.json()["extra"]["reason"] == "too_many_images"
    assert scripted["current"].calls == ()


@pytest.mark.parametrize("case", ["no_key", "object_missing", "unsupported", "too_large"])
async def test_unusable_image_is_rejected(
    client: AsyncClient,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    case: str,
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key: str | None = crop_key(source.document.id, source.question.id, uuid4())
    expected = {
        "no_key": "image_missing",
        "object_missing": "image_missing",
        "unsupported": "image_unsupported",
        "too_large": "image_too_large",
    }[case]
    if case == "no_key":
        key = None
    elif case == "unsupported":
        key = original_key(source.document.id)
        await memory_storage.put_bytes(
            key, b"%PDF-1.7", bucket=Bucket.DOCUMENTS, content_type="application/pdf"
        )
    elif case == "too_large":
        assert key is not None
        data = b"\xff\xd8" + b"0" * (8 * 1024 * 1024 - 1)
        await memory_storage.put_bytes(key, data, bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    await _add_question_asset(session_factory, source, key=key, position=0)

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 409, response.text
    assert response.json()["extra"]["reason"] == expected
    assert scripted["current"].calls == ()


async def test_image_of_exactly_eight_megabytes_is_accepted(
    client: AsyncClient,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """旧实现 ``bytes.byteLength > 8 * 1024 * 1024`` 才拒——正好 8 MB 放行。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = crop_key(source.document.id, source.question.id, uuid4())
    data = b"\xff\xd8" + b"0" * (8 * 1024 * 1024 - 2)
    await memory_storage.put_bytes(key, data, bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    await _add_question_asset(session_factory, source, key=key, position=0)

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 201, response.text


async def test_unknown_or_foreign_question_is_not_found(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    foreign = await _seed_source(session_factory, seeded_teacher, tenant_id=seeded_teacher.other_tenant.id)

    for question_id in (uuid4(), foreign.question.id):
        response = await _generate(client, mint_token(), question_id)
        assert response.status_code == 404, response.text
        assert response.json()["code"] == "not_found"
    assert await _count(session_factory, VariationRun) == 0


async def test_school_admin_cannot_generate(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: Any,
    scripted: dict[str, Any],
) -> None:
    """``VARIATION_GENERATE`` 校管是 ○（粗粒度闸门一律 404）。"""
    source = await _seed_source(session_factory, seeded_teacher)

    response = await _generate(client, mint_token(sub="u-school-admin-demo"), source.question.id)

    assert response.status_code == 404, response.text


@pytest.mark.parametrize(
    "overrides",
    [
        {"count": 0},
        {"count": 4},
        {"focus": "重" * 121},
        {"instructions": "要" * 501},
        {"idempotencyKey": "too-short"},
        {"idempotencyKey": "含中文的请求标识含中文的请求标识含中文"},
        {"idempotencyKey": "a" * 101},
        {"difficulty": "hard"},
        {"qualityMode": "slow"},
        {"diagramMode": "always"},
    ],
)
async def test_out_of_range_parameters_are_422(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    overrides: dict[str, Any],
) -> None:
    source = await _seed_source(session_factory, seeded_teacher)

    response = await _generate(client, mint_token(), source.question.id, **overrides)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert await _count(session_factory, VariationRun) == 0


async def test_boundary_parameters_are_accepted(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    third = _variation("已知 x + 9 = 12，求 x 的值是多少？")
    scripted["current"] = ScriptedModel(results=[_generation(_V1, _V2, third)])

    response = await _generate(
        client,
        mint_token(),
        source.question.id,
        count=3,
        focus="重" * 120,
        instructions="要" * 500,
        idempotencyKey="A_b-" * 4,
        difficulty="mixed",
        qualityMode="quick",
        diagramMode="never",
    )

    # never 模式下 _V1 带图 → 规则层淘汰，只剩两道 < 3 → 422 variation_rejected（参数本身合法）。
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "variation_rejected"


# ── 审校拒绝与检查点 ② ──────────────────────────────────────────────────────


async def test_review_below_threshold_fails_the_run(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    scripted["current"] = ScriptedModel(
        results=[_generation(_V1, _V2, _V_BAD), _review(_verdict(1, _V1, score=74), _verdict(2, _V2))]
    )
    key = _key()

    response = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)

    assert response.status_code == 422, response.text
    problem = response.json()
    assert problem["code"] == "variation_rejected"
    assert problem["extra"]["rule"] == "review_below_threshold"
    assert len(problem["extra"]["rejected"]) == 1
    assert await _count(session_factory, VariationCandidate) == 0

    by_key = await client.get(f"/variation-runs/by-key/{key}", headers=_auth(mint_token()))
    assert by_key.status_code == 200, by_key.text
    run = by_key.json()
    assert run["status"] == "failed"
    assert run["errorCode"] == "variation_rejected"
    assert run["error"] == problem["detail"]
    assert run["completedAt"] is not None
    assert run["candidates"] == []


async def test_failed_run_persists_the_rule_layer_rejection_count(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """final-fix Task 5（A-Minor-2）：``count=2`` 时候选池窗口是 ``target_count + 2 = 4``——命题

    Agent 返回 4 道候选，3 道题型与原题（single）不一致被规则层淘汰，只剩 1 道 < 2 道要求 →
    ``too_few_candidates`` 422（HTTP 响应体 ``extra.rejected`` 按 §4.3 截断到两条）。此前
    ``_RunWriter.fail`` 只写 ``error``/``error_code``，``GET /variation-runs/by-key/{key}`` 对
    失败的运行恒报 ``workflow.rejectedCandidateCount: 0``/``rejectedReasons: []``——修完之后
    必须报出规则层真实淘汰的 3 道、3 条非空原因（不是截断后的 2 条）。
    """
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    bad_1 = _variation("已知 x + 7 = 9，求 x 的值是多少？", type="multiple")
    bad_2 = _variation("已知 x + 8 = 10，求 x 的值是多少？", type="multiple")
    bad_3 = _variation("已知 x + 6 = 8，求 x 的值是多少？", type="multiple")
    good = _variation("已知 x + 3 = 7，求 x 的值是多少？")
    scripted["current"] = ScriptedModel(results=[_generation(bad_1, bad_2, bad_3, good)])
    key = _key()

    response = await _generate(client, mint_token(), source.question.id, count=2, idempotencyKey=key)

    assert response.status_code == 422, response.text
    problem = response.json()
    assert problem["code"] == "variation_rejected"
    assert problem["extra"]["rule"] == "too_few_candidates"
    assert len(problem["extra"]["rejected"]) == 2  # HTTP 响应体截断到两条（§4.3），不是完整计数

    by_key = await client.get(f"/variation-runs/by-key/{key}", headers=_auth(mint_token()))
    assert by_key.status_code == 200, by_key.text
    run = by_key.json()
    assert run["status"] == "failed"
    workflow = run["workflow"]
    assert workflow["rejectedCandidateCount"] == 3
    assert len(workflow["rejectedReasons"]) == 3
    assert all(reason for reason in workflow["rejectedReasons"])


async def test_model_error_fails_the_run_with_its_code(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    from jianti_core.errors import ModelTimeoutError

    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    scripted["current"] = ScriptedModel(raises=ModelTimeoutError("模型响应超时"))

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 504, response.text
    assert response.json()["code"] == "model_timeout"
    async with session_factory() as session:
        run = (await session.execute(select(VariationRun))).scalar_one()
    assert run.status is VariationRunStatus.FAILED
    assert run.error == "模型响应超时"
    assert (run.result_json or {})["error_code"] == "model_timeout"


def _edit_during_generation(
    session_factory: SessionFactory, edit: Callable[[AsyncSession], Awaitable[None]]
) -> Callable[[], Awaitable[None]]:
    async def hook() -> None:
        async with session_factory() as other:
            await edit(other)
            await other.commit()

    return hook


async def test_source_edited_during_generation_discards_the_batch(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """检查点 ②：模型调用结束后重算哈希，与创建时不同 → 409 ``source_changed``，一道候选都不落。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)

    async def edit(other: AsyncSession) -> None:
        await other.execute(
            update(Question).where(Question.id == source.question.id).values(stem="改过的题干内容")
        )

    scripted["current"] = _HookedModel(
        ScriptedModel(results=_reviewed_script()), _edit_during_generation(session_factory, edit)
    )

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert await _count(session_factory, VariationCandidate) == 0
    async with session_factory() as session:
        run = (await session.execute(select(VariationRun))).scalar_one()
    assert run.status is VariationRunStatus.FAILED
    assert (run.result_json or {})["error_code"] == "source_changed"


async def test_source_leaving_the_bank_during_generation_discards_the_batch(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """原题所在文档改回 ``reviewing``（离开题库）：题目内容没变，但它已不在题库里 → ``source_changed``。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)

    async def edit(other: AsyncSession) -> None:
        await other.execute(
            update(Document).where(Document.id == source.document.id).values(status=DocumentStatus.REVIEWING)
        )

    scripted["current"] = _HookedModel(
        ScriptedModel(results=_reviewed_script()), _edit_during_generation(session_factory, edit)
    )

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert await _count(session_factory, VariationCandidate) == 0


# ── 合并组（R20）─────────────────────────────────────────────────────────────


async def test_non_main_member_is_resolved_to_its_group_main(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    main = await _seed_source(session_factory, seeded_teacher, document_name="甲卷")
    member = await _seed_source(session_factory, seeded_teacher, document_name="乙卷")
    async with session_factory() as session:
        group = QuestionMergeGroup(
            tenant_id=seeded_teacher.home_tenant.id,
            owner_id=seeded_teacher.user.id,
            fingerprint="f" * 64,
            main_question_id=main.question.id,
            main_pinned=False,
        )
        session.add(group)
        await session.flush()
        await session.execute(
            update(Question)
            .where(Question.id.in_([main.question.id, member.question.id]))
            .values(merge_group_id=group.id)
        )
        await session.commit()

    response = await _generate(client, mint_token(), member.question.id)

    assert response.status_code == 201, response.text
    assert response.json()["sourceQuestionId"] == str(main.question.id)
    run = await _load_run(session_factory, response.json()["runId"])
    assert run.source_question_id == main.question.id


async def test_main_switched_by_another_import_during_generation_is_not_a_change(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """R20：生成期间另一份带答案的卷入库、主版本被自动换掉——原题那一行没变、仍在题库里 → 照常 201。

    原题「有答案状态但答案为空」（``has_answer`` 为假、``ineligibility_reason`` 放行），于是带答案的一份进来时
    按决策 42 自动当主版本。
    """
    await _seed_profile(session_factory)
    tenant_id = seeded_teacher.home_tenant.id
    source = await _seed_source(session_factory, seeded_teacher, document_name="纯试卷", answer="")
    newcomer = await _seed_source(
        session_factory, seeded_teacher, document_name="答案卷", document_status=DocumentStatus.REVIEWING
    )
    async with session_factory() as session:
        document = await session.get(Document, source.document.id)
        assert document is not None
        await enter_bank_for_document(session, tenant_id=tenant_id, document=document)
        await session.commit()

    async def edit(other: AsyncSession) -> None:
        document = await other.get(Document, newcomer.document.id)
        assert document is not None
        document.status = DocumentStatus.COMPLETE
        await other.flush()
        await enter_bank_for_document(other, tenant_id=tenant_id, document=document)

    scripted["current"] = _HookedModel(
        ScriptedModel(results=_reviewed_script()), _edit_during_generation(session_factory, edit)
    )

    response = await _generate(client, mint_token(), source.question.id)

    assert response.status_code == 201, response.text
    assert response.json()["sourceQuestionId"] == str(source.question.id)
    async with session_factory() as session:
        group = (await session.execute(select(QuestionMergeGroup))).scalar_one()
    assert group.main_question_id == newcomer.question.id


# ── 幂等与僵尸运行（§4.1、R17）──────────────────────────────────────────────


async def test_replaying_an_awaiting_teacher_key_returns_the_cached_run_without_calling_the_model(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    first = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)
    assert first.status_code == 201, first.text
    replay_model = ScriptedModel()
    scripted["current"] = replay_model

    replay = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)

    assert replay.status_code == 200, replay.text
    body = replay.json()
    assert body["cached"] is True
    assert body["runId"] == first.json()["runId"]
    assert body["candidates"] == first.json()["candidates"]
    assert replay_model.calls == ()
    assert await _count(session_factory, VariationRun) == 1


@pytest.mark.parametrize(
    ("status", "error", "detail"),
    [
        (VariationRunStatus.GENERATING, None, "同一批变式题正在生成，请稍候"),
        (VariationRunStatus.VALIDATING, None, "同一批变式题正在生成，请稍候"),
        (VariationRunStatus.REVIEWING, None, "同一批变式题正在生成，请稍候"),
        (VariationRunStatus.FAILED, "审校 Agent 没有返回有效 JSON", "审校 Agent 没有返回有效 JSON"),
        (VariationRunStatus.FAILED, None, "上次生成失败，请重新发起"),
        (VariationRunStatus.CANCELLED, None, "这批候选题已经放弃，请重新发起"),
        (VariationRunStatus.COMPLETE, None, "这批候选题已经处理完成"),
    ],
)
async def test_replaying_a_key_in_any_other_state_is_an_idempotency_conflict(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    status: VariationRunStatus,
    error: str | None,
    detail: str,
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    run = await _seed_run(
        session_factory, tenant_id=seeded_teacher.home_tenant.id, key=key, status=status, error=error
    )

    response = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)

    assert response.status_code == 409, response.text
    problem = response.json()
    assert problem["code"] == "idempotency_conflict"
    assert problem["detail"] == detail
    assert problem["extra"] == {"runId": str(run.id), "status": status.value}
    assert scripted["current"].calls == ()


async def test_same_key_in_another_tenant_is_independent(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """唯一约束是 ``(tenant_id, idempotency_key)``：别的租户用过同一个键，与本租户无关。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    await _seed_run(
        session_factory, tenant_id=seeded_teacher.other_tenant.id, key=key, status=VariationRunStatus.COMPLETE
    )

    response = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)

    assert response.status_code == 201, response.text


async def test_zombie_run_is_swept_to_failed_and_a_new_key_can_start_again(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    zombie = await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        key=key,
        status=VariationRunStatus.REVIEWING,
        updated_at_offset=timedelta(minutes=16),
    )

    response = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)

    assert response.status_code == 409, response.text
    problem = response.json()
    assert problem["code"] == "idempotency_conflict"
    assert problem["detail"] == _STALE_ERROR
    assert problem["extra"] == {"runId": str(zombie.id), "status": "failed"}
    swept = await _load_run(session_factory, zombie.id)
    assert swept.status is VariationRunStatus.FAILED
    assert swept.error == _STALE_ERROR
    assert swept.completed_at is not None
    # 裁定 (c)：稳定的 error_code 合并进原有 result_json（阶段记录不丢）。
    assert (swept.result_json or {})["error_code"] == STALE_RUN_ERROR_CODE == "variation_run_interrupted"
    assert [entry["stage"] for entry in (swept.result_json or {})["stage_history"]] == ["generating"]
    assert scripted["current"].calls == ()

    fresh = await _generate(client, mint_token(), source.question.id)
    assert fresh.status_code == 201, fresh.text


async def test_run_updated_fourteen_minutes_ago_is_not_a_zombie(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        key=key,
        status=VariationRunStatus.GENERATING,
        updated_at_offset=timedelta(minutes=14),
    )

    response = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)

    assert response.status_code == 409, response.text
    assert response.json()["extra"]["status"] == "generating"


@pytest.mark.parametrize("by", ["id", "key"])
async def test_get_sweeps_its_own_zombie_run(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    by: str,
) -> None:
    """R17：轮询不会永远停在 ``generating``——GET 对这一条运行做同样的 15 分钟判定。"""
    key = _key()
    zombie = await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        key=key,
        status=VariationRunStatus.GENERATING,
        updated_at_offset=timedelta(minutes=16),
    )
    other = await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        key=_key(),
        status=VariationRunStatus.GENERATING,
        updated_at_offset=timedelta(minutes=16),
    )
    path = f"/variation-runs/{zombie.id}" if by == "id" else f"/variation-runs/by-key/{key}"

    response = await client.get(path, headers=_auth(mint_token()))

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["runId"] == str(zombie.id)
    assert body["status"] == "failed"
    assert body["error"] == _STALE_ERROR
    assert body["errorCode"] == "variation_run_interrupted"
    assert [entry["stage"] for entry in body["workflow"]["stageHistory"]] == ["generating"]
    assert body["cached"] is False
    assert body["candidates"] == []
    # 只扫这一条：同租户另一条僵尸留给它自己的 GET / 同键 POST。
    assert (await _load_run(session_factory, other.id)).status is VariationRunStatus.GENERATING


async def test_get_run_by_key_and_by_id_return_the_generated_run(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    created = await _generate(client, mint_token(), source.question.id, idempotencyKey=key)
    assert created.status_code == 201, created.text

    by_key = await client.get(f"/variation-runs/by-key/{key}", headers=_auth(mint_token()))
    by_id = await client.get(f"/variation-runs/{created.json()['runId']}", headers=_auth(mint_token()))

    assert by_key.status_code == 200 and by_id.status_code == 200
    assert by_key.json() == by_id.json()
    # 内存 SQLite 读回来的时间没有时区（POST 回执用的是内存里带 UTC 的那份）——比较时去掉这层差异；
    # PostgreSQL 上是 timestamptz，两边一致。
    stamps = ("createdAt", "updatedAt", "completedAt")
    read, written = dict(by_key.json()), dict(created.json())
    for field in stamps:
        assert read.pop(field).rstrip("Z") == written.pop(field).rstrip("Z")
    assert read == written


async def test_get_run_unknown_or_foreign_is_not_found(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
) -> None:
    key = _key()
    foreign = await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.other_tenant.id,
        key=key,
        status=VariationRunStatus.GENERATING,
    )

    for path in (
        f"/variation-runs/by-key/{_key()}",
        f"/variation-runs/by-key/{key}",
        f"/variation-runs/{uuid4()}",
        f"/variation-runs/{foreign.id}",
    ):
        response = await client.get(path, headers=_auth(mint_token()))
        assert response.status_code == 404, f"{path}: {response.text}"
        assert response.json()["code"] == "not_found"


# ── 候选题不进题库 ────────────────────────────────────────────────────────────


async def test_candidates_do_not_appear_in_the_bank_or_the_approved_list(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    created = await _generate(client, mint_token(), source.question.id)
    assert created.status_code == 201, created.text
    candidate_stems = {c["question"]["stem"] for c in created.json()["candidates"]}

    overview = await client.get("/bank/overview", headers=_auth(mint_token()))
    approved = await client.get("/questions/approved", headers=_auth(mint_token()))

    assert overview.status_code == 200, overview.text
    assert approved.status_code == 200, approved.text
    assert [item["id"] for item in overview.json()["items"]] == [str(source.question.id)]
    assert overview.json()["stats"]["approved"] == 1
    assert [item["id"] for item in approved.json()] == [str(source.question.id)]
    stems = {item["stem"] for item in overview.json()["items"]} | {item["stem"] for item in approved.json()}
    assert not stems & candidate_stems
    assert await _count(session_factory, Question) == 1


# ── 计量用独立短会话、并发与僵尸状态收口（Task 9 fix round 1）──────────────────


async def test_generation_endpoint_meters_through_scoped_short_sessions() -> None:
    """变式端点的模型依赖是 ``scoped_model``：配额 / 用量每次各开一个短会话，不借请求会话——几分钟的模型
    调用期间请求会话不占连接、不停在事务里。本文件其余测试都只覆盖 ``scoped_model``：端点若还用
    ``model``，它们会打到真实网关。
    """
    route = next(
        candidate
        for candidate in variations_router.router.routes
        if isinstance(candidate, APIRoute) and candidate.path == "/questions/{question_id}/variations"
    )
    assert isinstance(route, APIRoute)
    dependencies = {dependency.call for dependency in route.dependant.dependencies}
    assert scoped_model in dependencies
    assert model not in dependencies

    ctx = TenantContext(tenant_id=uuid4(), role=Role.TEACHER, user_id=uuid4())
    metered = await scoped_model(ctx)
    assert isinstance(metered, MeteredModel)
    assert isinstance(metered._quota, ScopedQuotaRepository)
    assert isinstance(metered._sink, ScopedUsageRepository)


def _ctx(teacher: SeededTeacher) -> TenantContext:
    return TenantContext(tenant_id=teacher.home_tenant.id, role=Role.TEACHER, user_id=teacher.user.id)


def _quick_request(question_id: UUID, key: str) -> StartVariationRequest:
    return StartVariationRequest(
        question_id=question_id,
        params=VariationParams(
            count=2,
            difficulty="similar",
            focus="",
            instructions="",
            quality_mode=VariationQualityMode.QUICK,
            diagram_mode=VariationDiagramMode.AUTO,
        ),
        idempotency_key=key,
        generator_profile_id=None,
        reviewer_profile_id=None,
    )


async def test_insert_conflict_without_a_visible_run_reraises_the_integrity_error(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """裁定 (a)：插入撞了唯一约束、回查却找不到那一行 → 原样抛出 ``IntegrityError``，不冒认成「正在生成」。

    按键查询整个换成「永远没有」，库里其实已有同键的运行——插入真的撞上 ``(tenant_id, idempotency_key)``。
    """
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        key=key,
        status=VariationRunStatus.GENERATING,
    )

    async def _never(session: AsyncSession, tenant_id: UUID, idempotency_key: str) -> VariationRun | None:
        return None

    monkeypatch.setattr(variation_service, "_run_by_key", _never)
    scripted_model = ScriptedModel(results=_quick_script())

    async with session_factory() as session:
        with pytest.raises(IntegrityError):
            await start_variation_run(
                session,
                ctx=_ctx(seeded_teacher),
                model=scripted_model,
                storage=InMemoryStorage(),
                request=_quick_request(source.question.id, key),
            )

    assert scripted_model.calls == ()
    assert await _count(session_factory, VariationRun) == 1


async def test_insert_conflict_falls_back_to_the_replay_rules(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """并发同键那一支：预检没看见、插入撞上、回查看见对方 → 照重放规则（对方已在等教师 → 缓存）。

    真正的多连接并发在 integration；这里让第一次按键查询「撒谎」，在 SQLite 上走到同一支。
    """
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    existing = await _seed_run(
        session_factory,
        tenant_id=seeded_teacher.home_tenant.id,
        key=key,
        status=VariationRunStatus.AWAITING_TEACHER,
    )
    real_run_by_key = variation_service._run_by_key
    lookups = {"count": 0}

    async def _flaky(session: AsyncSession, tenant_id: UUID, idempotency_key: str) -> VariationRun | None:
        lookups["count"] += 1
        if lookups["count"] == 1:
            return None
        return await real_run_by_key(session, tenant_id, idempotency_key)

    monkeypatch.setattr(variation_service, "_run_by_key", _flaky)
    scripted_model = ScriptedModel(results=_quick_script())

    async with session_factory() as session:
        run, cached = await start_variation_run(
            session,
            ctx=_ctx(seeded_teacher),
            model=scripted_model,
            storage=InMemoryStorage(),
            request=_quick_request(source.question.id, key),
        )

    assert cached is True
    assert run.id == existing.id
    assert lookups["count"] == 2
    assert scripted_model.calls == ()
    assert await _count(session_factory, VariationRun) == 1


@pytest.mark.parametrize(
    ("quality_mode", "on_call", "stages"),
    [
        # quick：命题调用期间被扫 → 之后的 validating 阶段写不进去。
        ("quick", 1, ["generating"]),
        # reviewed：审校调用期间被扫 → 最后那次 awaiting_teacher 写不进去。
        ("reviewed", 2, ["generating", "validating", "reviewing"]),
    ],
)
async def test_run_swept_during_generation_is_not_resurrected(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    quality_mode: str,
    on_call: int,
    stages: list[str],
) -> None:
    """裁定 (b)：生成期间，另一个请求（轮询的 GET）把这条运行判成僵尸、扫成 ``failed``——本请求之后的

    写入都带「还在跑」的条件，不再生效：409 ``variation_run_state_conflict``（``status: failed``），运行保留
    扫描写下的原因与 ``error_code``，一道候选都不落。
    """
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    key = _key()
    tenant_id = seeded_teacher.home_tenant.id

    async def sweep_it() -> None:
        async with session_factory() as other:
            await other.execute(
                update(VariationRun)
                .where(VariationRun.idempotency_key == key)
                .values(updated_at=now() - timedelta(minutes=16))
            )
            assert await sweep_stale_runs(other, tenant_id=tenant_id, idempotency_key=key) == 1
            await other.commit()

    script = _quick_script() if quality_mode == "quick" else _reviewed_script()
    scripted["current"] = _HookedModel(ScriptedModel(results=script), sweep_it, on_call=on_call)

    response = await _generate(
        client, mint_token(), source.question.id, idempotencyKey=key, qualityMode=quality_mode
    )

    assert response.status_code == 409, response.text
    problem = response.json()
    assert problem["code"] == "variation_run_state_conflict"
    assert problem["extra"] == {"status": "failed"}
    assert len(scripted["current"].calls) == on_call
    assert await _count(session_factory, VariationCandidate) == 0
    async with session_factory() as session:
        run = (
            await session.execute(select(VariationRun).where(VariationRun.idempotency_key == key))
        ).scalar_one()
    assert run.status is VariationRunStatus.FAILED
    assert run.error == _STALE_ERROR
    assert (run.result_json or {})["error_code"] == "variation_run_interrupted"
    assert [entry["stage"] for entry in (run.result_json or {})["stage_history"]] == stages

