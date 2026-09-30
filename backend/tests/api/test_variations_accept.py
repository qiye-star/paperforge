"""``POST /variation-runs/{id}/accept`` 与 ``POST /variation-runs/{id}/discard``
（docs/rebuild/11 Task 10，§4.1、§2.1⑥、§3.2③、§4.3、§4.4）。

覆盖：

- 采用一部分：未选的变 ``rejected``、运行 ``complete``、``acceptedCandidateIds``；
- 新题的字段：``approved``、``needs_human_review`` false、``confidence``（reviewed = score/100、
  quick = 0.85）、``folder_id`` 继承、``parent_question_id``、``variation_kind``、``variation_review``、
  标签 ``source = ai``（R13）；合成文档的字段与 180 字截断；
- 有图的候选落 ``question_assets``，key 在**新**合成文档下、``InMemoryStorage`` 里确有对象；
- 采用后题库立刻可见、``isVariation``、``variationBlockedReason == "is_variation"``、不进合并组（R21）；
  对新变式再生成 → 409 ``is_variation``；
- 状态冲突（重复采用、放弃后采用、候选不属于本批）→ 409；参数越界 → 422；
- 原题被换下主版本仍可采用（R20）；原题离开题库（文档改回 ``reviewing``，R25）/ 被改 / 被删（含预检与
  锁之间被删）→ 409 ``source_changed``；检查点 ③ 在锁内重算失败时写过的 PNG 被清理；
- R21 全系统成立：补建合并组（``backfill-merge``）与把变式题改回 ``approved``（``PATCH``）都不给它指纹、
  不让它进组，哪怕它与题库里另一道题一模一样；
- 放弃幂等。

运行都经真实的生成端点造出来（``ScriptedModel`` 覆盖 ``scoped_model`` 依赖，写法照
``test_variations_generate.py``），哈希、候选内容与审校记录因此与生产路径逐字节一致。真正的多连接
并发（两个 session 抢同一批）与 PostgreSQL 上的两阶段清理在 ``tests/integration/test_variation_accept.py``。
"""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.admin.backfill_merge import run_merge_backfill
from jianti_adapters.bank import variation_service
from jianti_adapters.bank.question_groups import (
    document_fingerprints,
    enter_bank,
    enter_bank_for_document,
)
from jianti_adapters.bank.snapshots import load_variation_source
from jianti_adapters.db.enums import (
    AnswerStatus,
    AssetKind,
    AssetRole,
    DocumentStatus,
    QuestionStatus,
    QuestionType,
    TagSource,
    VariationCandidateStatus,
    VariationRunStatus,
)
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionFolder,
    QuestionMergeGroup,
    QuestionTag,
    Tag,
    TagCatalog,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.ingestion import Document, DocumentSection
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import scoped_model
from jianti_api.main import app
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.bank.variations import GENERATED_DOCUMENT_MIME
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, TokenUsage
from jianti_domains.ports import ModelCallResult
from jianti_domains.storage_keys import Bucket, generated_key
from tests.api.conftest import MintTokenFn, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

_STEM = "已知 x + 1 = 3，求 x 的值是多少？"
_OPTIONS = [{"key": "A", "content": "1"}, {"key": "B", "content": "2"}]
_BBOX = {"x": 0.0, "y": 0.0, "width": 100.0, "height": 100.0}
_FULL_PAGE = {"x": 0, "y": 0, "width": 100, "height": 100}
_DIAGRAM = {
    "version": 1,
    "kind": "geometry",
    "altText": "数轴上的点 A",
    "elements": [{"type": "point", "at": [100, 100], "label": "A"}],
}
_CHART = {
    "version": 1,
    "kind": "chart",
    "altText": "一组柱状数据",
    "elements": [{"type": "point", "at": [200, 200], "label": "P"}],
}
#: 本租户 ``tag_catalog`` 里「数学 · 初中」的自定义标签：命题模型可选（``allowed_tags_for``），
#: 采用时挂上、``source = ai``。
_CATALOG_TAG = "一元一次方程"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _key() -> str:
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


_V1 = _variation("已知 x + 2 = 6，求 x 的值是多少？", diagram=_DIAGRAM, tags=[_CATALOG_TAG])
_V2 = _variation("已知 x + 5 = 9，求 x 的值是多少？", changeNote="换一组数")
_V3 = _variation("已知 x + 4 = 10，求 x 的值是多少？", diagram=_CHART)


def _result(payload: dict[str, Any]) -> ModelCallResult:
    return ModelCallResult(
        text=json.dumps(payload, ensure_ascii=False), usage=TokenUsage(), profile_id=uuid4(), model="m"
    )


def _generation(*variations: dict[str, Any]) -> ModelCallResult:
    return _result({"variations": list(variations)})


def _verdict(index: int, final: dict[str, Any], *, score: int, verdict: str = "pass") -> dict[str, Any]:
    return {"index": index, "verdict": verdict, "score": score, "issues": [], "finalVariation": final}


def _reviewed_script() -> list[ModelCallResult]:
    """count = 3：三道都过规则层，审校 92 / 81（修订）/ 88。"""
    return [
        _generation(_V1, _V2, _V3),
        _result(
            {
                "reviews": [
                    _verdict(1, _V1, score=92),
                    _verdict(2, _V2, score=81, verdict="revise"),
                    _verdict(3, _V3, score=88),
                ]
            }
        ),
    ]


def _quick_script() -> list[ModelCallResult]:
    return [_generation(_V1, _V2)]


@pytest.fixture
def scripted() -> Iterator[dict[str, Any]]:
    holder: dict[str, Any] = {"current": ScriptedModel(results=_reviewed_script())}
    app.dependency_overrides[scoped_model] = lambda: holder["current"]
    yield holder
    app.dependency_overrides.pop(scoped_model, None)


# ── 种子数据 ──────────────────────────────────────────────────────────────


async def _seed_profile(session_factory: SessionFactory) -> ModelProfile:
    config = load_model_gateway_config()
    ciphertext, iv = encrypt_secret("sk-test-secret-value", config)
    async with session_factory() as session:
        row = ModelProfile(
            tenant_id=PLATFORM_TENANT_ID,
            display_name="平台模型",
            provider=ModelProtocol.ANTHROPIC_MESSAGES,
            scope=ModelProfileScope.PLATFORM,
            base_url="https://example.com/v1",
            model="claude",
            api_key_ciphertext=ciphertext,
            api_key_iv=iv,
            api_key_mask="sk-***alue",
            enabled=True,
            is_multimodal=True,
        )
        session.add(row)
        await session.commit()
        return row


@dataclass(frozen=True)
class _Source:
    document: Document
    section: DocumentSection
    question: Question
    folder: QuestionFolder | None


async def _seed_source(
    session_factory: SessionFactory,
    teacher: SeededTeacher,
    *,
    document_name: str = "示例试卷",
    document_status: DocumentStatus = DocumentStatus.COMPLETE,
    with_folder: bool = True,
    with_catalog_tag: bool = True,
    **question_fields: Any,
) -> _Source:
    """一份带完整来源字段的文档 + 一节 + 一道「在题库里、可以生成变式」的题（放在一个文件夹里）；

    ``with_catalog_tag`` 顺带往本租户 ``tag_catalog`` 放一个「数学 · 初中」的自定义标签（同租户只能放一次）。
    """
    tenant = teacher.home_tenant.id
    async with session_factory() as session:
        folder = QuestionFolder(tenant_id=tenant, name="一元一次方程专题") if with_folder else None
        if folder is not None:
            session.add(folder)
        document = Document(
            tenant_id=tenant,
            created_by=teacher.user.id,
            name=document_name,
            mime_type="application/pdf",
            page_count=1,
            status=document_status,
            subject="数学",
            grade="初二",
            source_year=2025,
            source_exam_type="期中",
            source_region="浙江",
            source_textbook="人教版",
            source_school="示例一中",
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
            "folder_id": folder.id if folder is not None else None,
        }
        values.update(question_fields)
        question = Question(**values)
        session.add(question)
        if with_catalog_tag:
            session.add(TagCatalog(tenant_id=tenant, subject="数学", stage="middle", name=_CATALOG_TAG))
        await session.commit()
        return _Source(document=document, section=section, question=question, folder=folder)


async def _generate(
    client: AsyncClient, token: str, question_id: UUID, *, count: int = 3, quality_mode: str = "reviewed"
) -> Response:
    return await client.post(
        f"/questions/{question_id}/variations",
        json={
            "count": count,
            "difficulty": "harder",
            "focus": "",
            "instructions": "",
            "qualityMode": quality_mode,
            "diagramMode": "auto",
            "idempotencyKey": _key(),
        },
        headers=_auth(token),
    )


async def _generated_run(
    client: AsyncClient, token: str, source: _Source, *, count: int = 3, quality_mode: str = "reviewed"
) -> dict[str, Any]:
    response = await _generate(client, token, source.question.id, count=count, quality_mode=quality_mode)
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    assert body["status"] == "awaiting_teacher"
    return body


async def _accept(
    client: AsyncClient, token: str, run_id: str | UUID, candidate_ids: Sequence[Any]
) -> Response:
    return await client.post(
        f"/variation-runs/{run_id}/accept",
        json={"candidateIds": [str(candidate_id) for candidate_id in candidate_ids]},
        headers=_auth(token),
    )


async def _discard(client: AsyncClient, token: str, run_id: str | UUID) -> Response:
    return await client.post(f"/variation-runs/{run_id}/discard", headers=_auth(token))


async def _count(session_factory: SessionFactory, entity: type[Any], *where: Any) -> int:
    async with session_factory() as session:
        stmt = select(func.count()).select_from(entity)
        if where:
            stmt = stmt.where(*where)
        return int((await session.execute(stmt)).scalar_one())


async def _generated_objects(storage: InMemoryStorage) -> list[str]:
    return [
        stat.key
        async for stat in storage.list_objects(bucket=Bucket.DOCUMENTS, prefix="documents/")
        if "/generated/" in stat.key
    ]


async def _candidate_statuses(
    session_factory: SessionFactory, run_id: str | UUID
) -> list[VariationCandidateStatus]:
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(VariationCandidate.status)
                .where(VariationCandidate.run_id == UUID(str(run_id)))
                .order_by(VariationCandidate.ordinal)
            )
        ).scalars()
        return list(rows)


async def _run_status(session_factory: SessionFactory, run_id: str | UUID) -> VariationRunStatus:
    async with session_factory() as session:
        run = await session.get(VariationRun, UUID(str(run_id)))
        assert run is not None
        return run.status


# ── 采用：成功路径 ─────────────────────────────────────────────────────────


async def test_accepting_one_of_three_promotes_it_and_rejects_the_rest(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    first = run["candidates"][0]

    response = await _accept(client, mint_token(), run["runId"], [first["id"]])

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["runId"] == run["runId"]
    assert body["accepted"] == 1
    assert len(body["questions"]) == 1
    promoted = body["questions"][0]
    question_id = UUID(promoted["id"])

    # 回执就是题库卡片（``BankQuestionOut``）。
    assert promoted["stem"] == _V1["stem"]
    assert promoted["status"] == "approved"
    assert promoted["needsHumanReview"] is False
    assert promoted["isVariation"] is True
    assert promoted["variationBlockedReason"] == "is_variation"
    assert promoted["merge"] is None
    assert source.folder is not None and promoted["folderId"] == str(source.folder.id)
    assert promoted["variation"]["difficulty"] == "harder"
    assert promoted["variation"]["changeNote"] == "改变数值"
    assert promoted["variation"]["reviewStatus"] == "passed"
    assert promoted["variation"]["review"]["score"] == 92
    assert promoted["document"]["origin"] == "generated"
    assert promoted["document"]["sourceRemoved"] is True
    assert promoted["document"]["documentName"] == "AI 变式 · 示例试卷"
    assert [tag["name"] for tag in promoted["tags"]] == [_CATALOG_TAG]
    assert [tag["source"] for tag in promoted["tags"]] == ["ai"]
    assert len(promoted["assets"]) == 1
    asset = promoted["assets"][0]
    assert (asset["role"], asset["kind"], asset["label"]) == ("question", "figure", "数轴上的点 A")
    assert asset["imageUrl"] is not None

    # 运行 complete、未选的两道 rejected、选中的 accepted + promoted_question_id。
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.COMPLETE
    assert await _candidate_statuses(session_factory, run["runId"]) == [
        VariationCandidateStatus.ACCEPTED,
        VariationCandidateStatus.REJECTED,
        VariationCandidateStatus.REJECTED,
    ]
    async with session_factory() as session:
        accepted_row = await session.get(VariationCandidate, UUID(first["id"]))
        stored_run = await session.get(VariationRun, UUID(run["runId"]))
    assert accepted_row is not None and accepted_row.promoted_question_id == question_id
    assert stored_run is not None and stored_run.completed_at is not None
    result = stored_run.result_json or {}
    assert result["accepted_candidate_ids"] == [first["id"]]
    assert isinstance(result["accepted_at"], str)
    # 生成时写的可追溯信息还在（合并，不是覆盖）。
    assert [entry["stage"] for entry in result["stage_history"]] == ["generating", "validating", "reviewing"]

    read = await client.get(f"/variation-runs/{run['runId']}", headers=_auth(mint_token()))
    assert read.status_code == 200, read.text
    assert read.json()["status"] == "complete"
    assert read.json()["workflow"]["acceptedCandidateIds"] == [first["id"]]
    assert [c["status"] for c in read.json()["candidates"]] == ["accepted", "rejected", "rejected"]

    # 题图：key 在**新**合成文档下，对象确实写进了存储。
    async with session_factory() as session:
        question = await session.get(Question, question_id)
        assert question is not None
        assets = (
            (await session.execute(select(QuestionAsset).where(QuestionAsset.question_id == question_id)))
            .scalars()
            .all()
        )
    assert len(assets) == 1
    expected_key = generated_key(question.document_id, question_id)
    assert expected_key == f"documents/{question.document_id}/generated/{question_id}/diagram.png"
    row = assets[0]
    assert (row.crop_key, row.source_key) == (expected_key, expected_key)
    assert (row.kind, row.role, row.label, row.position) == (
        AssetKind.FIGURE,
        AssetRole.QUESTION,
        "数轴上的点 A",
        0,
    )
    assert (row.native_width, row.native_height, row.page_id, row.source) == (720, 480, None, None)
    assert row.bbox == _FULL_PAGE
    stat = await memory_storage.stat(expected_key, bucket=Bucket.DOCUMENTS)
    assert stat is not None and stat.content_type == "image/png"
    assert await _generated_objects(memory_storage) == [expected_key]


async def test_promoted_question_and_synthetic_document_carry_the_inherited_fields(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    chosen = [run["candidates"][2]["id"], run["candidates"][1]["id"]]

    response = await _accept(client, mint_token(), run["runId"], chosen)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["accepted"] == 2
    # 按 candidateIds 的顺序：先第 3 道、再第 2 道；题号跟着这个顺序。
    assert [q["stem"] for q in body["questions"]] == [_V3["stem"], _V2["stem"]]
    ids = [UUID(q["id"]) for q in body["questions"]]

    async with session_factory() as session:
        questions = [await session.get(Question, question_id) for question_id in ids]
        document_ids = {q.document_id for q in questions if q is not None}
        assert len(document_ids) == 1
        document = await session.get(Document, document_ids.pop())
        sections = (
            (await session.execute(select(DocumentSection).where(DocumentSection.document_id == document.id)))
            .scalars()
            .all()
            if document is not None
            else []
        )
        tag_rows = (
            await session.execute(select(QuestionTag.question_id).where(QuestionTag.question_id.in_(ids)))
        ).all()

    assert document is not None
    assert document.tenant_id == seeded_teacher.home_tenant.id
    assert document.created_by == seeded_teacher.user.id
    assert document.name == "AI 变式 · 示例试卷"
    assert document.mime_type == GENERATED_DOCUMENT_MIME
    assert document.status is DocumentStatus.COMPLETE
    assert document.page_count == 0
    assert document.source_removed_at is not None
    assert document.original_key is None
    assert (
        document.subject,
        document.grade,
        document.source_year,
        document.source_exam_type,
        document.source_region,
        document.source_textbook,
        document.source_school,
    ) == ("数学", "初二", 2025, "期中", "浙江", "人教版", "示例一中")
    assert [(s.ordinal, s.label, s.subject) for s in sections] == [(0, "AI 变式", "数学")]

    third, second = questions
    assert third is not None and second is not None
    for number, question in (("1", third), ("2", second)):
        assert question.number == number
        assert question.section_id == sections[0].id
        assert question.tenant_id == seeded_teacher.home_tenant.id
        assert question.created_by == seeded_teacher.user.id
        assert question.status is QuestionStatus.APPROVED
        assert question.needs_human_review is False
        assert question.answer_status is AnswerStatus.PRESENT
        assert question.page_number == 1
        assert question.bbox == _FULL_PAGE
        assert float(question.score) == 0
        assert question.parent_question_id == source.question.id
        assert question.folder_id == (source.folder.id if source.folder else None)
        # R21：变式题不进合并组。
        assert question.fingerprint is None
        assert question.merge_group_id is None
        assert question.material_id is None
    assert third.type is QuestionType.SINGLE
    assert third.options == [{"key": "A", "content": "3"}, {"key": "B", "content": "4"}]
    assert (third.answer, third.analysis) == ("B", "移项计算即可。")
    assert third.confidence == pytest.approx(0.88)
    assert second.confidence == pytest.approx(0.81)
    assert third.variation_kind == "harder:改变数值"
    assert second.variation_kind == "harder:换一组数"
    assert second.variation_review_status == "revised"
    assert second.variation_review == {
        "mode": "multi_agent",
        "status": "revised",
        "score": 81,
        "issues": [],
        "reviewer": "平台模型",
    }
    # 第 3 道是 chart → graph；第 2 道没有图也没有标签（原题也没有标签可回落）。
    async with session_factory() as session:
        kinds = (
            await session.execute(
                select(QuestionAsset.question_id, QuestionAsset.kind).where(
                    QuestionAsset.question_id.in_(ids)
                )
            )
        ).all()
    assert [tuple(row) for row in kinds] == [(third.id, AssetKind.GRAPH)]
    assert list(tag_rows) == []
    assert await _generated_objects(memory_storage) == [generated_key(third.document_id, third.id)]


async def test_quick_mode_promotes_with_fixed_confidence(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher, with_folder=False)
    scripted["current"] = ScriptedModel(results=_quick_script())
    run = await _generated_run(client, mint_token(), source, count=2, quality_mode="quick")

    response = await _accept(client, mint_token(), run["runId"], [c["id"] for c in run["candidates"]])

    assert response.status_code == 200, response.text
    assert response.json()["accepted"] == 2
    async with session_factory() as session:
        rows = (
            (await session.execute(select(Question).where(Question.parent_question_id == source.question.id)))
            .scalars()
            .all()
        )
        tags = (
            await session.execute(
                select(Tag.name, QuestionTag.source).join(QuestionTag, QuestionTag.tag_id == Tag.id)
            )
        ).all()
    assert sorted(row.confidence for row in rows) == [pytest.approx(0.85), pytest.approx(0.85)]
    assert all(row.variation_review_status == "rules_passed" for row in rows)
    assert all((row.variation_review or {}).get("score") is None for row in rows)
    assert all(row.folder_id is None for row in rows)
    # R13：命题模型从允许目录里挑的标签挂上，``source = ai``。
    assert [tuple(row) for row in tags] == [(_CATALOG_TAG, TagSource.AI)]
    assert await _candidate_statuses(session_factory, run["runId"]) == [VariationCandidateStatus.ACCEPTED] * 2


async def test_promoted_variation_is_in_the_bank_and_cannot_seed_another_generation(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    accepted = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])
    assert accepted.status_code == 200, accepted.text
    promoted_id = accepted.json()["questions"][0]["id"]

    overview = await client.get("/bank/overview", headers=_auth(mint_token()))

    assert overview.status_code == 200, overview.text
    items = {item["id"]: item for item in overview.json()["items"]}
    assert set(items) == {str(source.question.id), promoted_id}
    card = items[promoted_id]
    assert card["isVariation"] is True
    assert card["variationBlockedReason"] == "is_variation"
    assert card["merge"] is None
    assert card["document"]["origin"] == "generated"
    assert card["assets"][0]["imageUrl"] is not None
    assert overview.json()["stats"]["approved"] == 2
    # R14：合成文档不出现在上传工作台的文档列表里。
    documents = await client.get("/documents", headers=_auth(mint_token()))
    assert documents.status_code == 200, documents.text
    assert [item["id"] for item in documents.json()["items"]] == [str(source.document.id)]

    # 变式不能套娃。
    again = await _generate(client, mint_token(), UUID(promoted_id), count=1)
    assert again.status_code == 409, again.text
    assert again.json()["code"] == "variation_source_ineligible"
    assert again.json()["extra"]["reason"] == "is_variation"


async def test_promoted_variation_source_names_the_question_it_was_generated_from(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """合成文档那条来源标 ``origin = generated`` 并带父题的出处（文档、节、题号），卡片据此写「由《…》
    第 N 题生成」而不是合成文档自己的名字 + 节名 + 题号。``sourceRemoved`` 照旧为真（合成文档的写锁），
    前端按 ``origin`` 不显示「原卷已移除」。原卷题那条是 ``original``、``generatedFrom`` 为空；父题不在了
    （``parent_question_id`` 被置空）时 ``generatedFrom`` 也为空。
    """
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher, number="11")
    run = await _generated_run(client, mint_token(), source)
    accepted = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])
    assert accepted.status_code == 200, accepted.text
    promoted = accepted.json()["questions"][0]

    expected_from = {"documentName": "示例试卷", "sectionLabel": "第一部分", "number": "11"}
    [own] = promoted["sources"]
    assert own["origin"] == "generated"
    assert own["generatedFrom"] == expected_from
    assert (own["documentName"], own["sectionLabel"], own["number"]) == ("AI 变式 · 示例试卷", "AI 变式", "1")
    assert own["sourceRemoved"] is True

    overview = await client.get("/bank/overview", headers=_auth(mint_token()))
    assert overview.status_code == 200, overview.text
    items = {item["id"]: item for item in overview.json()["items"]}
    assert items[promoted["id"]]["sources"][0]["origin"] == "generated"
    assert items[promoted["id"]]["sources"][0]["generatedFrom"] == expected_from
    [original] = items[str(source.question.id)]["sources"]
    assert original["origin"] == "original"
    assert original["generatedFrom"] is None

    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id == UUID(promoted["id"])).values(parent_question_id=None)
        )
        await session.commit()
    detail = await client.get(f"/questions/{promoted['id']}", headers=_auth(mint_token()))
    assert detail.status_code == 200, detail.text
    [orphan] = detail.json()["sources"]
    assert orphan["origin"] == "generated"
    assert orphan["generatedFrom"] is None


async def test_long_source_document_name_is_truncated_to_180_characters(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher, document_name="卷" * 200)
    run = await _generated_run(client, mint_token(), source)

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][1]["id"]])

    assert response.status_code == 200, response.text
    name = response.json()["questions"][0]["document"]["documentName"]
    assert name == ("AI 变式 · " + "卷" * 200)[:180]
    assert len(name) == 180


async def test_source_demoted_from_main_after_generation_can_still_be_accepted(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """R20：生成之后另一份带答案的卷入库、原题被换下主版本——那道题本身没变、仍在题库里 → 照常采用。"""
    await _seed_profile(session_factory)
    tenant_id = seeded_teacher.home_tenant.id
    source = await _seed_source(
        session_factory, seeded_teacher, document_name="纯试卷", answer="", with_folder=False
    )
    async with session_factory() as session:
        document = await session.get(Document, source.document.id)
        assert document is not None
        await enter_bank_for_document(session, tenant_id=tenant_id, document=document)
        await session.commit()
    run = await _generated_run(client, mint_token(), source)
    newcomer = await _seed_source(
        session_factory,
        seeded_teacher,
        document_name="答案卷",
        document_status=DocumentStatus.REVIEWING,
        with_folder=False,
        with_catalog_tag=False,
    )
    async with session_factory() as session:
        document = await session.get(Document, newcomer.document.id)
        assert document is not None
        document.status = DocumentStatus.COMPLETE
        await session.flush()
        await enter_bank_for_document(session, tenant_id=tenant_id, document=document)
        await session.commit()
        group = (await session.execute(select(QuestionMergeGroup))).scalar_one()
    assert group.main_question_id == newcomer.question.id

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])

    assert response.status_code == 200, response.text
    promoted = response.json()["questions"][0]
    assert promoted["merge"] is None
    async with session_factory() as session:
        row = await session.get(Question, UUID(promoted["id"]))
    assert row is not None
    assert row.parent_question_id == source.question.id
    assert row.merge_group_id is None and row.fingerprint is None


# ── R21：变式题永不进合并组（10f 的两条入口也挡住）──────────────────────────


async def _seed_twin(session_factory: SessionFactory, teacher: SeededTeacher, *, name: str) -> _Source:
    """同一位老师另一份已入库文档里、与候选 2（``_V2``，无题图）内容完全相同的一道普通题。"""
    return await _seed_source(
        session_factory,
        teacher,
        document_name=name,
        with_folder=False,
        with_catalog_tag=False,
        stem=_V2["stem"],
        options=_V2["options"],
        answer=_V2["answer"],
        analysis=_V2["analysis"],
    )


async def _enter_bank(session_factory: SessionFactory, tenant_id: UUID, document_id: UUID) -> None:
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        assert document is not None
        await enter_bank_for_document(session, tenant_id=tenant_id, document=document)
        await session.commit()


async def test_merge_backfill_never_fingerprints_or_groups_a_promoted_variation(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """``jianti-admin backfill-merge`` 遍历每份已入库文档（合成文档也在内）：变式题与另一份卷上的题一模一样，
    也不存指纹、不建组；之后再入库的同一道题只与那道普通题合并，挑不到变式题。"""
    await _seed_profile(session_factory)
    tenant_id = seeded_teacher.home_tenant.id
    source = await _seed_source(session_factory, seeded_teacher, with_folder=False)
    run = await _generated_run(client, mint_token(), source)
    twin = await _seed_twin(session_factory, seeded_teacher, name="另一份试卷")
    accepted = await _accept(client, mint_token(), run["runId"], [run["candidates"][1]["id"]])
    assert accepted.status_code == 200, accepted.text
    promoted_id = UUID(accepted.json()["questions"][0]["id"])
    assert accepted.json()["questions"][0]["stem"] == twin.question.stem

    async with session_factory() as session:
        result = await run_merge_backfill(session, tenant_id=tenant_id)
        await session.commit()

    assert result.documents == 3
    async with session_factory() as session:
        promoted = await session.get(Question, promoted_id)
        twin_row = await session.get(Question, twin.question.id)
    assert promoted is not None and twin_row is not None
    assert promoted.fingerprint is None and promoted.merge_group_id is None
    # 补建真的跑过普通文档：那道普通题存下了指纹，只是没有可合并的伙伴。
    assert twin_row.fingerprint is not None and twin_row.merge_group_id is None
    assert await _count(session_factory, QuestionMergeGroup) == 0

    later = await _seed_twin(session_factory, seeded_teacher, name="后来导入的试卷")
    await _enter_bank(session_factory, tenant_id, later.document.id)

    async with session_factory() as session:
        group = (await session.execute(select(QuestionMergeGroup))).scalar_one()
        members = set(
            (await session.execute(select(Question.id).where(Question.merge_group_id == group.id))).scalars()
        )
        promoted = await session.get(Question, promoted_id)
    assert members == {twin.question.id, later.question.id}
    assert group.main_question_id != promoted_id
    assert promoted is not None and promoted.fingerprint is None and promoted.merge_group_id is None


@pytest.mark.parametrize(
    ("mime_type", "provenance"),
    [
        ("application/pdf", {"parent_external_id": "package-q-1"}),
        ("application/pdf", {"variation_review": {}}),
        (GENERATED_DOCUMENT_MIME, {}),
    ],
    ids=["variation-in-ordinary-document", "empty-review-object", "plain-row-in-generated-document"],
)
async def test_enter_bank_itself_refuses_variations_and_generated_documents(
    session_factory: SessionFactory,
    seeded_teacher: SeededTeacher,
    mime_type: str,
    provenance: dict[str, Any],
) -> None:
    """守卫在 ``enter_bank`` 这个唯一的入口上：哪怕调用方直接把另一道题的指纹递进来，变式题（四个来历字段任一
    非空，``{}`` 的审校记录也算）或合成文档里的题都原样返回 ``single``——指纹、``merge_group_id`` 都不碰。"""
    tenant_id = seeded_teacher.home_tenant.id
    twin = await _seed_twin(session_factory, seeded_teacher, name="另一份试卷")
    await _enter_bank(session_factory, tenant_id, twin.document.id)
    host = await _seed_source(
        session_factory,
        seeded_teacher,
        document_name="宿主文档",
        with_folder=False,
        with_catalog_tag=False,
        stem=_V2["stem"],
        options=_V2["options"],
        **provenance,
    )
    async with session_factory() as session:
        await session.execute(
            update(Document).where(Document.id == host.document.id).values(mime_type=mime_type)
        )
        await session.commit()

    async with session_factory() as session:
        twin_row = await session.get(Question, twin.question.id)
        question = await session.get(Question, host.question.id)
        assert twin_row is not None and twin_row.fingerprint is not None and question is not None
        outcome = await enter_bank(
            session,
            tenant_id=tenant_id,
            question=question,
            fingerprint=twin_row.fingerprint,
            owner_id=seeded_teacher.user.id,
        )
        await session.commit()

    assert outcome == "single"
    async with session_factory() as session:
        row = await session.get(Question, host.question.id)
    assert row is not None and row.fingerprint is None and row.merge_group_id is None
    assert await _count(session_factory, QuestionMergeGroup) == 0


async def test_variation_inside_an_ordinary_document_never_merges_nor_makes_its_neighbours_ambiguous(
    session_factory: SessionFactory, seeded_teacher: SeededTeacher
) -> None:
    """``enter_bank`` 自己的守卫（不靠合成文档那层整份跳过）：普通文档里的一道变式题（比如将来 ``.jianti``
    导入的、只带 ``parent_external_id``）与另一份卷上的题一模一样，也不存指纹、不进组；它也不参与本文档
    「撞指纹」的判定——同文档里与它内容相同的普通题照常拿到指纹。"""
    tenant_id = seeded_teacher.home_tenant.id
    twin = await _seed_twin(session_factory, seeded_teacher, name="另一份试卷")
    await _enter_bank(session_factory, tenant_id, twin.document.id)
    host = await _seed_source(
        session_factory,
        seeded_teacher,
        document_name="带变式的试卷",
        with_folder=False,
        with_catalog_tag=False,
        stem="已知 2x = 8，求 x 的值是多少？",
    )
    async with session_factory() as session:
        values = {
            "tenant_id": tenant_id,
            "document_id": host.document.id,
            "section_id": host.section.id,
            "created_by": seeded_teacher.user.id,
            "type": QuestionType.SINGLE,
            "options": _V2["options"],
            "answer": _V2["answer"],
            "analysis": _V2["analysis"],
            "page_number": 1,
            "bbox": _BBOX,
            "status": QuestionStatus.APPROVED,
            "needs_human_review": False,
        }
        # 与另一份卷上的普通题相同；与本文档第 1 题相同（撞指纹的判定不该把第 1 题拖下水）。
        imported = Question(**values, number="2", stem=_V2["stem"], parent_external_id="package-q-1")
        same_as_host = Question(**values, number="3", stem=host.question.stem, variation_kind="similar:改数")
        session.add_all([imported, same_as_host])
        await session.commit()

    async with session_factory() as session:
        fingerprints = await document_fingerprints(session, tenant_id=tenant_id, document_id=host.document.id)
    assert set(fingerprints) == {host.question.id}
    assert fingerprints[host.question.id] is not None

    await _enter_bank(session_factory, tenant_id, host.document.id)

    async with session_factory() as session:
        rows = {
            row.id: row
            for row in (
                await session.execute(select(Question).where(Question.document_id == host.document.id))
            ).scalars()
        }
    assert rows[imported.id].fingerprint is None and rows[imported.id].merge_group_id is None
    assert rows[same_as_host.id].fingerprint is None and rows[same_as_host.id].merge_group_id is None
    assert rows[host.question.id].fingerprint is not None
    assert await _count(session_factory, QuestionMergeGroup) == 0


async def test_patching_a_promoted_variation_back_to_approved_keeps_it_out_of_merge_groups(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """``PATCH /questions/{id}`` 把变式题改回 ``approved`` 会走 ``enter_bank_for_question``——同样不存指纹、
    不进组。"""
    await _seed_profile(session_factory)
    tenant_id = seeded_teacher.home_tenant.id
    source = await _seed_source(session_factory, seeded_teacher, with_folder=False)
    run = await _generated_run(client, mint_token(), source)
    twin = await _seed_twin(session_factory, seeded_teacher, name="另一份试卷")
    await _enter_bank(session_factory, tenant_id, twin.document.id)
    accepted = await _accept(client, mint_token(), run["runId"], [run["candidates"][1]["id"]])
    assert accepted.status_code == 200, accepted.text
    promoted_id = accepted.json()["questions"][0]["id"]

    for status in ("pending", "approved"):
        patched = await client.patch(
            f"/questions/{promoted_id}", json={"status": status}, headers=_auth(mint_token())
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["status"] == status
        assert patched.json()["merge"] is None

    async with session_factory() as session:
        promoted = await session.get(Question, UUID(promoted_id))
        twin_row = await session.get(Question, twin.question.id)
    assert promoted is not None and twin_row is not None
    assert promoted.fingerprint is None and promoted.merge_group_id is None
    assert twin_row.fingerprint is not None and twin_row.merge_group_id is None
    assert await _count(session_factory, QuestionMergeGroup) == 0


# ── 采用：原题变化（检查点 ③）──────────────────────────────────────────────


async def test_source_edited_after_generation_is_source_changed(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    async with session_factory() as session:
        await session.execute(
            update(Question).where(Question.id == source.question.id).values(stem="改过的题干内容")
        )
        await session.commit()

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert await _count(session_factory, Document, Document.mime_type == GENERATED_DOCUMENT_MIME) == 0
    assert await _count(session_factory, Question) == 1
    assert await _generated_objects(memory_storage) == []
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.AWAITING_TEACHER
    assert (
        await _candidate_statuses(session_factory, run["runId"])
        == [VariationCandidateStatus.AWAITING_TEACHER] * 3
    )


async def test_source_document_back_to_reviewing_is_source_changed(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """R25：原题所在文档改回 ``reviewing``——题目内容没变，但它已不在题库里。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    async with session_factory() as session:
        await session.execute(
            update(Document).where(Document.id == source.document.id).values(status=DocumentStatus.REVIEWING)
        )
        await session.commit()

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert await _count(session_factory, Question) == 1


async def test_deleted_source_is_source_changed(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    """原题被删后外键 ``SET NULL``（SQLite 测试不开外键，这里直接置空）。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    async with session_factory() as session:
        await session.execute(
            update(VariationRun).where(VariationRun.id == UUID(run["runId"])).values(source_question_id=None)
        )
        await session.commit()

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert response.json()["detail"] == "原题已不存在，无法采用本批候选题"


async def test_source_deleted_between_the_pre_check_and_the_lock_is_source_changed(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """预检通过、PNG 写完之后原题被删（外键把运行的 ``source_question_id`` 置空）→ 锁内看到「原题已不存在」，
    报 ``source_changed`` 而不是状态冲突；写过的 PNG 删掉。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    real_put = memory_storage.put_bytes

    async def _put_then_delete_source(key: str, data: bytes, *, bucket: Bucket, content_type: str) -> Any:
        stat = await real_put(key, data, bucket=bucket, content_type=content_type)
        async with session_factory() as other:
            # PostgreSQL 上删原题时外键 ``SET NULL`` 置空运行的原题；SQLite 测试不开外键，两步都手写。
            await other.execute(
                update(VariationRun)
                .where(VariationRun.id == UUID(run["runId"]))
                .values(source_question_id=None)
            )
            await other.execute(delete(Question).where(Question.id == source.question.id))
            await other.commit()
        return stat

    monkeypatch.setattr(memory_storage, "put_bytes", _put_then_delete_source)

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert response.json()["detail"] == "原题已不存在，无法采用本批候选题"
    assert await _generated_objects(memory_storage) == []
    assert await _count(session_factory, Document, Document.mime_type == GENERATED_DOCUMENT_MIME) == 0
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.AWAITING_TEACHER


async def test_source_changed_under_the_lock_cleans_up_the_written_diagrams(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """检查点 ③ 的锁内那一次：预检通过、题图 PNG 已写进存储，锁住原题之前另一个请求改了题干 →
    409 ``source_changed``，事务没提交，写过的 PNG 全部删掉（两阶段清理，§4.4）。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    # 服务模块按名调用它（``from ... import``），打桩打在服务模块的这个名字上；真实现从来源模块取。
    real_load = load_variation_source
    seen_objects: list[list[str]] = []

    async def _edit_then_load(
        session: AsyncSession, *, tenant_id: UUID, question_id: UUID, lock: bool = False, **kwargs: Any
    ) -> Any:
        if lock:
            seen_objects.append(await _generated_objects(memory_storage))
            async with session_factory() as other:
                await other.execute(update(Question).where(Question.id == question_id).values(answer="A"))
                await other.commit()
        return await real_load(session, tenant_id=tenant_id, question_id=question_id, lock=lock, **kwargs)

    monkeypatch.setattr(variation_service, "load_variation_source", _edit_then_load)

    response = await _accept(
        client, mint_token(), run["runId"], [run["candidates"][0]["id"], run["candidates"][2]["id"]]
    )

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "source_changed"
    assert response.json()["detail"] == "原题在采用前发生了变化，请放弃本批并重新生成"
    # 锁内重算之前两张 PNG 确实已经写进去了，失败后一张不剩。
    assert len(seen_objects) == 1 and len(seen_objects[0]) == 2
    assert await _generated_objects(memory_storage) == []
    assert await _count(session_factory, Document, Document.mime_type == GENERATED_DOCUMENT_MIME) == 0
    assert await _count(session_factory, Question) == 1
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.AWAITING_TEACHER
    assert (
        await _candidate_statuses(session_factory, run["runId"])
        == [VariationCandidateStatus.AWAITING_TEACHER] * 3
    )


@pytest.mark.parametrize(
    ("column", "patch", "rule"),
    [
        ("content_json", {"type": "multiple"}, "type_mismatch"),
        ("content_json", {"stem": _STEM}, "duplicate_stem"),
        ("review_json", {"score": 101}, "stored_review_invalid"),
    ],
)
async def test_candidate_failing_revalidation_is_rejected_without_writing_anything(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
    column: str,
    patch: dict[str, Any],
    rule: str,
) -> None:
    """落库的候选在采用时再过一遍规则层与审校记录校验：被改坏的一道 → 422 ``variation_rejected``。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    target = UUID(run["candidates"][0]["id"])
    async with session_factory() as session:
        candidate = await session.get(VariationCandidate, target)
        assert candidate is not None
        setattr(candidate, column, {**getattr(candidate, column), **patch})
        await session.commit()

    response = await _accept(client, mint_token(), run["runId"], [target])

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "variation_rejected"
    assert response.json()["extra"]["rule"] == rule
    assert await _generated_objects(memory_storage) == []
    assert await _count(session_factory, Question) == 1
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.AWAITING_TEACHER


# ── 采用：状态冲突、参数、归属 ─────────────────────────────────────────────


async def test_accepting_twice_is_a_state_conflict(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    memory_storage: InMemoryStorage,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    first = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])
    assert first.status_code == 200, first.text

    for candidate in (run["candidates"][0], run["candidates"][1]):
        again = await _accept(client, mint_token(), run["runId"], [candidate["id"]])
        assert again.status_code == 409, again.text
        assert again.json()["code"] == "variation_run_state_conflict"
        assert again.json()["detail"] == "这批候选题已经入库"
        assert again.json()["extra"]["status"] == "complete"
    assert await _count(session_factory, Question) == 2
    assert len(await _generated_objects(memory_storage)) == 1


async def test_candidate_from_another_run_is_a_state_conflict(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    scripted["current"] = ScriptedModel(results=_reviewed_script())
    other = await _generated_run(client, mint_token(), source)

    for candidate_ids in (
        [other["candidates"][0]["id"]],
        [run["candidates"][0]["id"], other["candidates"][1]["id"]],
        [str(uuid4())],
    ):
        response = await _accept(client, mint_token(), run["runId"], candidate_ids)
        assert response.status_code == 409, response.text
        assert response.json()["code"] == "variation_run_state_conflict"
        assert response.json()["detail"] == "候选题不存在、已处理或不属于本批次"
    assert await _count(session_factory, Question) == 1


async def test_run_that_is_not_awaiting_the_teacher_cannot_be_accepted(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    async with session_factory() as session:
        await session.execute(
            update(VariationRun)
            .where(VariationRun.id == UUID(run["runId"]))
            .values(status=VariationRunStatus.FAILED)
        )
        await session.commit()

    response = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "variation_run_state_conflict"
    assert response.json()["detail"] == "这批候选题当前不可采用"
    assert response.json()["extra"]["status"] == "failed"


@pytest.mark.parametrize("count", [0, 4])
async def test_candidate_count_out_of_range_is_422(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    count: int,
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    ids = [c["id"] for c in run["candidates"]] + [str(uuid4())]

    response = await _accept(client, mint_token(), run["runId"], ids[:count])

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.AWAITING_TEACHER


@pytest.mark.parametrize(
    "payload", [{"candidateIds": ["same"]}, {"candidateIds": "x"}, {}, {"candidateIds": ["x"]}]
)
async def test_malformed_candidate_ids_are_422(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    payload: dict[str, Any],
) -> None:
    """重复的 id、不是列表、缺字段、不是 uuid → 422（``same`` 在请求里替换成同一个候选 id 写两遍）。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    body = dict(payload)
    if body.get("candidateIds") == ["same"]:
        body["candidateIds"] = [run["candidates"][0]["id"]] * 2

    response = await client.post(
        f"/variation-runs/{run['runId']}/accept", json=body, headers=_auth(mint_token())
    )

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_unknown_or_foreign_run_is_not_found(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    async with session_factory() as session:
        await session.execute(
            update(VariationRun)
            .where(VariationRun.id == UUID(run["runId"]))
            .values(tenant_id=seeded_teacher.other_tenant.id)
        )
        await session.commit()

    for run_id in (uuid4(), run["runId"]):
        accepted = await _accept(client, mint_token(), run_id, [run["candidates"][0]["id"]])
        discarded = await _discard(client, mint_token(), run_id)
        for response in (accepted, discarded):
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "not_found"


async def test_school_admin_cannot_accept_or_discard(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_school_admin: Any,
    scripted: dict[str, Any],
) -> None:
    """``VARIATION_GENERATE`` 校管是 ○（粗粒度闸门一律 404）。"""
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    admin = mint_token(sub="u-school-admin-demo")

    assert (await _accept(client, admin, run["runId"], [run["candidates"][0]["id"]])).status_code == 404
    assert (await _discard(client, admin, run["runId"])).status_code == 404
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.AWAITING_TEACHER


# ── 放弃 ─────────────────────────────────────────────────────────────────


async def test_discarding_rejects_every_candidate_and_is_idempotent(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)

    first = await _discard(client, mint_token(), run["runId"])

    assert first.status_code == 200, first.text
    body = first.json()
    assert body["runId"] == run["runId"]
    assert body["status"] == "cancelled"
    assert body["error"] is None
    assert body["completedAt"] is not None
    assert [c["status"] for c in body["candidates"]] == ["rejected"] * 3
    assert await _candidate_statuses(session_factory, run["runId"]) == [VariationCandidateStatus.REJECTED] * 3

    second = await _discard(client, mint_token(), run["runId"])
    assert second.status_code == 200, second.text
    assert second.json()["status"] == "cancelled"
    assert second.json()["completedAt"].rstrip("Z") == body["completedAt"].rstrip("Z")

    accepted = await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])
    assert accepted.status_code == 409, accepted.text
    assert accepted.json()["code"] == "variation_run_state_conflict"
    assert accepted.json()["extra"]["status"] == "cancelled"
    assert await _count(session_factory, Question) == 1


@pytest.mark.parametrize(
    "status", [VariationRunStatus.COMPLETE, VariationRunStatus.FAILED, VariationRunStatus.GENERATING]
)
async def test_run_that_is_not_awaiting_the_teacher_cannot_be_discarded(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
    status: VariationRunStatus,
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    async with session_factory() as session:
        await session.execute(
            update(VariationRun).where(VariationRun.id == UUID(run["runId"])).values(status=status)
        )
        await session.commit()

    response = await _discard(client, mint_token(), run["runId"])

    assert response.status_code == 409, response.text
    assert response.json()["code"] == "variation_run_state_conflict"
    assert response.json()["detail"] == "这批候选题当前不可放弃"
    assert response.json()["extra"]["status"] == status.value
    assert (
        await _candidate_statuses(session_factory, run["runId"])
        == [VariationCandidateStatus.AWAITING_TEACHER] * 3
    )


async def test_discarding_after_accepting_is_a_state_conflict(
    client: AsyncClient,
    session_factory: SessionFactory,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    scripted: dict[str, Any],
) -> None:
    await _seed_profile(session_factory)
    source = await _seed_source(session_factory, seeded_teacher)
    run = await _generated_run(client, mint_token(), source)
    assert (
        await _accept(client, mint_token(), run["runId"], [run["candidates"][0]["id"]])
    ).status_code == 200

    response = await _discard(client, mint_token(), run["runId"])

    assert response.status_code == 409, response.text
    assert response.json()["extra"]["status"] == "complete"
    assert await _run_status(session_factory, run["runId"]) is VariationRunStatus.COMPLETE
