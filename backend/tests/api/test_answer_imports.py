"""``/documents/{id}/answer-imports/*``：答案卷补充导入的三个端点。

对应 ``.superpowers/sdd/10-任务清单/task-5b-brief.md`` 的验收清单，逐条一个测试：

- 首调建行并返回 ``importId``、非 final 批不写库 →
  ``test_non_final_batch_creates_the_row_and_touches_no_question``
- final 批默认只填空 →
  ``test_final_batch_fills_empty_answers_and_returns_four_partitions``
- ``overwrite=true`` 覆盖非 approved 题的现有答案 →
  ``test_final_overwrite_overwrites_non_approved``
- approved 题的现有答案永不被覆盖 →
  ``test_final_overwrite_true_still_protects_approved``
- ``"01"`` 匹配 ``"1"`` → ``test_leading_zero_number_matches_the_plain_number``
- 跨节同题号 → ``unknownNumbers`` → ``bind`` 后该项消失且答案落位 →
  ``test_bind_moves_an_unknown_number_onto_the_chosen_question``
- 跨租户 / 跨文档 404 → ``test_cross_tenant_source_document_is_404`` 等
- 模型失败 → ``status=failed`` + 正确错误码、同 ``importId`` 重试恢复 →
  ``test_model_failure_marks_the_row_failed_and_the_same_import_can_retry``
- 没配置模型 → 既有的 ``model_not_configured`` →
  ``test_missing_model_configuration_is_model_not_configured``
- 同一页重发幂等（替换而非累加） →
  ``test_resending_the_same_page_replaces_its_records``
- 图片字节不许进 JSON body → ``test_image_bytes_in_the_body_are_rejected``
- 跨页同题的两条抽取项按题合并（一条命中、答案 + 解析都在，与页序无关）→
  ``test_cross_page_duplicate_merges_answer_and_analysis_into_one_match`` /
  ``test_cross_page_merge_is_the_same_with_the_pages_reversed``
- R18：写库后重算 ``answer_status``（MISSING → PRESENT、只写解析 → MISSING）→
  ``test_final_write_recomputes_a_missing_answer_status_to_present`` /
  ``test_answer_status_falls_back_to_missing_when_only_analysis_is_written``

断言一律落到数据库状态（题目行的 ``answer``/``answer_status``、import 行的 ``status``/
``error``/``result_json``），不只看状态码——brief 明确要求这一点。模型用既有的
``ScriptedModel`` 注入，不新造机制。
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import AnswerStatus, QuestionStatus, QuestionType
from jianti_adapters.db.models.bank import Question
from jianti_adapters.db.models.billing import ModelProfile
from jianti_adapters.db.models.ingestion import (
    AnswerImport,
    Document,
    DocumentSection,
    Page,
)
from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.fake import ScriptedModel
from jianti_adapters.models.secret_box import encrypt_secret
from jianti_adapters.storage.memory import InMemoryStorage
from jianti_api.deps import model
from jianti_api.main import app
from jianti_core.errors import ModelError
from jianti_core.types import PLATFORM_TENANT_ID
from jianti_domains.ingestion.answer_import import ANSWER_IMPORT_SYSTEM_PROMPT, MAX_BATCH_PAGES
from jianti_domains.model_calls import ModelProfileScope, ModelProtocol, TokenUsage
from jianti_domains.ports import ModelCallResult
from jianti_domains.storage_keys import Bucket, page_key
from tests.api.conftest import MintTokenFn, SeededQuestions, SeededTeacher, seeded_uploader_id

SessionFactory = async_sessionmaker[AsyncSession]


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


#: 页图字节本身无关紧要——端点只 ``stat()`` 加读字节，从不解码（解码是上传确认那一步的事）。
_FAKE_JPEG = b"\xff\xd8\xff\xe0" + b"jianti" * 16


# ── 建模：一个可换牌的 ScriptedModel + 一个模型配置 + 一份答案卷 ──


def _entry(
    number: str,
    *,
    answer: str = "",
    analysis: str = "",
    confidence: float = 0.96,
    section: str | None = None,
) -> dict[str, Any]:
    return {
        "number": number,
        "answer": answer,
        "analysis": analysis,
        "confidence": confidence,
        "section": section,
    }


def _model_text(*entries: dict[str, Any]) -> str:
    return json.dumps({"matches": list(entries)}, ensure_ascii=False)


def _scripted(text: str) -> ScriptedModel:
    """一份只回固定文本的 ``ScriptedModel``。

    ``profile_id`` 随便填：端点（以及 ``MeteredModel`` 落用量）读的是
    ``request.profile.profile_id``，不是结果里回显的那个。
    """
    return ScriptedModel(
        result=ModelCallResult(
            text=text,
            usage=TokenUsage(input_tokens=10, output_tokens=5),
            profile_id=uuid4(),
            model="claude",
        )
    )


@pytest.fixture
def scripted_model() -> Iterator[dict[str, ScriptedModel]]:
    """把 ``model`` 依赖覆盖成一个**可换牌**的 ``ScriptedModel``。

    覆盖值是个读 ``holder["current"]`` 的 lambda，所以测试在两次请求之间换掉
    ``holder["current"]`` 就能让下一次调用拿到完全不同的结果（或抛错）——不需要新造什么
    "多脚本模型"，既有假实现就够了。写法照抄 ``tests/api/test_models.py`` 的覆盖方式。
    """
    holder: dict[str, ScriptedModel] = {"current": _scripted(_model_text())}
    app.dependency_overrides[model] = lambda: holder["current"]
    yield holder
    app.dependency_overrides.pop(model, None)


async def _seed_profile(
    session_factory: SessionFactory, *, tenant_id: UUID, is_multimodal: bool = True
) -> ModelProfile:
    """种一条平台池模型配置——``resolve_profile()`` 在未指定 profile 时的第三级回退。

    第一级（请求指定）与第二级（租户默认）本阶段都没有入口：冻结的请求形状里没有
    ``profileId``，所以生产路径落到平台池是常态。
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
            is_multimodal=is_multimodal,
        )
        session.add(row)
        await session.commit()
        return row


async def _seed_answer_sheet(
    session_factory: SessionFactory,
    storage: InMemoryStorage,
    *,
    tenant_id: UUID,
    page_numbers: tuple[int, ...] = (1,),
) -> Document:
    """一份"答案卷"文档：真正的 ``documents`` 行 + 逐页 ``pages`` 行 + 落进存储的页图。

    页图走 ``put_bytes`` 直接摆好（模拟浏览器已经用票据上传完），这正是规格要求的落盘路径
    ——旧实现把 base64 塞进请求体，新实现只引用已经上传好的页码。
    """
    document = Document(
        tenant_id=tenant_id,
        name="答案卷.pdf",
        mime_type="application/pdf",
        page_count=max(page_numbers),
    )
    keys: list[str] = []
    async with session_factory() as session:
        document.created_by = await seeded_uploader_id(session)  # 终审 C1：原卷只对上传者可见
        session.add(document)
        await session.flush()
        for number in page_numbers:
            key = page_key(document.id, number, f"{number:064d}", "jpg")
            session.add(
                Page(
                    tenant_id=tenant_id,
                    document_id=document.id,
                    page_number=number,
                    storage_key=key,
                    width=800,
                    height=1000,
                    checksum=f"checksum-{number}",
                )
            )
            keys.append(key)
        await session.commit()
    for key in keys:
        await storage.put_bytes(key, _FAKE_JPEG, bucket=Bucket.DOCUMENTS, content_type="image/jpeg")
    return document


async def _batch(
    client: AsyncClient,
    token: str,
    *,
    target_document_id: UUID,
    source_document_id: UUID,
    page_numbers: list[int],
    final: bool,
    import_id: UUID | None = None,
    overwrite: bool = False,
    source_name: str = "答案卷.pdf",
) -> Any:
    body: dict[str, Any] = {
        "sourceDocumentId": str(source_document_id),
        "sourceName": source_name,
        "final": final,
        "pageNumbers": page_numbers,
        "overwrite": overwrite,
    }
    if import_id is not None:
        body["importId"] = str(import_id)
    return await client.post(
        f"/documents/{target_document_id}/answer-imports/batches",
        headers=_auth(token),
        json=body,
    )


async def _questions(session_factory: SessionFactory, document_id: UUID) -> list[Question]:
    async with session_factory() as session:
        return list(
            (
                await session.execute(
                    select(Question)
                    .where(Question.document_id == document_id)
                    .order_by(Question.number)
                )
            )
            .scalars()
            .all()
        )


async def _answer_map(session_factory: SessionFactory, document_id: UUID) -> dict[str, str]:
    return {row.number: row.answer for row in await _questions(session_factory, document_id)}


async def _import_row(session_factory: SessionFactory, import_id: UUID) -> Any:
    async with session_factory() as session:
        return await session.get(AnswerImport, import_id)


async def _seed_sibling_document(session_factory: SessionFactory, *, tenant_id: UUID) -> Document:
    """同一租户里的**第二份**目标卷——"importId 是别的文档的"必须用同租户的第二份文档来测，
    否则跨租户校验会先一步 404，`row.document_id != document_id` 那条分支永远跑不到。"""
    async with session_factory() as session:
        document = Document(
            tenant_id=tenant_id,
            name="另一份试卷",
            mime_type="application/pdf",
            page_count=1,
            created_by=await seeded_uploader_id(session),
        )
        session.add(document)
        await session.commit()
        return document


async def _seed_sibling_question(session_factory: SessionFactory, *, tenant_id: UUID) -> Question:
    """同一租户、**另一份文档**里的一道题——``bind`` 的 ``document_id`` 那一半守卫的靶子。

    与 ``seeded_questions.other_question``（另一租户）不同，这道题的租户校验会放行，只有
    "题必须属于路径上这份目标卷"这一比能挡住它。
    """
    async with session_factory() as session:
        document = Document(
            tenant_id=tenant_id, name="同租户另一份试卷", mime_type="application/pdf", page_count=1
        )
        session.add(document)
        await session.flush()
        section = DocumentSection(
            tenant_id=tenant_id, document_id=document.id, ordinal=1, label="第一节"
        )
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=tenant_id,
            document_id=document.id,
            section_id=section.id,
            number="1",
            type=QuestionType.SINGLE,
            stem="同租户另一份试卷的题",
            page_number=1,
            bbox={"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
            status=QuestionStatus.APPROVED,
        )
        session.add(question)
        await session.commit()
        return question


# ── 建行 + 非 final 不写库 ──────────────────────────────────────


async def test_non_final_batch_creates_the_row_and_touches_no_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """首调不带 ``importId`` → 建行并返回它的 id；``final=false`` → 题目行一个都没动。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(
        _model_text(_entry("1", answer="答案一", analysis="解析一", confidence=0.5))
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "processing"
    import_id = UUID(body["importId"])

    # 返回的快照已经是"把这份累积写进去会是什么样"，但**什么都没写**。
    assert [match["number"] for match in body["matches"]] == ["1"]
    assert body["matches"][0]["questionId"] == str(seeded_questions.questions[0].id)
    assert body["matches"][0]["answerText"] == "答案一"
    assert body["lowConfidenceNumbers"] == ["1"]  # 0.5 < 0.82
    assert body["unknownNumbers"] == []
    assert sorted(body["missingNumbers"]) == ["2", "3"]

    # 数据库状态：题目行逐字未变（answer 仍为空、answer_status 仍是种下的 PRESENT、
    # status 仍是 APPROVED）。
    rows = await _questions(session_factory, seeded_questions.document.id)
    assert {row.answer for row in rows} == {""}
    assert {row.analysis for row in rows} == {""}
    assert {row.answer_status for row in rows} == {AnswerStatus.PRESENT}
    assert {row.status for row in rows} == {QuestionStatus.APPROVED}

    # import 行建出来了、状态是 processing、累积按页号存着。
    import_row = await _import_row(session_factory, import_id)
    assert import_row is not None
    assert import_row.status.value == "processing"
    assert import_row.document_id == seeded_questions.document.id
    assert import_row.source_document_id == sheet.id
    assert import_row.source_name == "答案卷.pdf"
    assert import_row.result_json == {
        "pages": {
            "1": [
                {
                    "number": "1",
                    "answer": "答案一",
                    "analysis": "解析一",
                    "confidence": 0.5,
                    "section": None,
                }
            ]
        }
    }

    # GET 端点回同一形状（组装函数只有一处）。
    fetched = await client.get(
        f"/documents/{seeded_questions.document.id}/answer-imports/{import_id}",
        headers=_auth(token),
    )
    assert fetched.status_code == 200, fetched.text
    assert fetched.json() == body


async def test_batch_reuses_a_passed_import_id(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """第二批带第一批判 ``importId``，累积按页号各存一份，不是各建一行。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id, page_numbers=(1, 2)
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    first = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    assert first.status_code == 200, first.text
    import_id = UUID(first.json()["importId"])

    scripted_model["current"] = _scripted(_model_text(_entry("2", answer="答案二")))
    second = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[2],
        final=False,
        import_id=import_id,
    )
    assert second.status_code == 200, second.text
    assert second.json()["importId"] == str(import_id)
    # 两页的答案都累积上了：题 1、2 都命中。
    assert sorted(match["number"] for match in second.json()["matches"]) == ["1", "2"]
    # 仍然没写库。
    assert set((await _answer_map(session_factory, seeded_questions.document.id)).values()) == {""}
    row = await _import_row(session_factory, import_id)
    assert set(row.result_json["pages"]) == {"1", "2"}


async def test_resending_the_same_page_replaces_its_records(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """同一页重发**替换**该页记录——幂等的全部机制，重发两次与只发一次的累积逐字节相同。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="第一次")))
    first = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = UUID(first.json()["importId"])
    first_json = (await _import_row(session_factory, import_id)).result_json

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="第二次")))
    second = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
        import_id=import_id,
    )
    assert second.status_code == 200, second.text
    second_json = (await _import_row(session_factory, import_id)).result_json

    # 替换而不是追加：这一页的记录只有一条，且换成第二次的内容。
    assert len(second_json["pages"]["1"]) == 1
    assert second_json["pages"]["1"][0]["answer"] == "第二次"
    assert second_json != first_json

    # 再发一次**同一个**响应 → 累积逐字节回到第一次的形态（真幂等，不是"只增不减"）。
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="第一次")))
    third = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
        import_id=import_id,
    )
    assert third.status_code == 200, third.text
    assert (await _import_row(session_factory, import_id)).result_json == first_json


# ── final：写库 ────────────────────────────────────────────────


async def test_final_batch_fills_empty_answers_and_returns_four_partitions(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """``final=true`` 默认只填空：空答案被写上，``answer_status`` 同步重算（R18）。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(
        _model_text(_entry("1", answer="答案一", analysis="解析一"))
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "complete"
    assert [match["number"] for match in body["matches"]] == ["1"]

    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["1"].answer == "答案一"
    assert rows["1"].analysis == "解析一"
    assert rows["1"].answer_status == AnswerStatus.PRESENT
    # 题号 2、3 没有命中 → 仍然空着。写库不改题目的审核状态。
    assert rows["2"].answer == ""
    assert rows["2"].answer_status == AnswerStatus.PRESENT  # 种下的值，本次没碰
    assert rows["3"].answer == ""
    assert rows["1"].status == QuestionStatus.APPROVED

    # 四类统计：写完之后还缺 2、3（组装函数重新查了题目行，所以这里反映的是终态）。
    assert body["unknownNumbers"] == []
    assert body["lowConfidenceNumbers"] == []
    assert sorted(body["missingNumbers"]) == ["2", "3"]

    import_row = await _import_row(session_factory, UUID(body["importId"]))
    assert import_row.status.value == "complete"
    assert import_row.error is None


async def test_final_write_recomputes_a_missing_answer_status_to_present(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """R18：题 1 种成 ``answer_status=MISSING`` + 空答案，写进答案后状态必须重算成 ``PRESENT``。

    ``Question.answer_status`` 的模型默认值就是 ``PRESENT``，所以既有的 final 测试（种下
    PRESENT、写的又是有答案的命中）**证明不了**这条重算存在——把 ``_apply_matches`` 里那两行
    删掉它照样绿。这里从 ``MISSING`` 起步，重算缺失时结果会停在 ``MISSING``，测试才咬得住。
    """
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    async with session_factory() as session:
        question = await session.get(Question, seeded_questions.questions[0].id)
        assert question is not None
        question.answer_status = AnswerStatus.MISSING
        await session.commit()

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )
    assert response.status_code == 200, response.text

    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["1"].answer == "答案一"
    assert rows["1"].answer_status == AnswerStatus.PRESENT
    # 没被写到的题保持种下的值（本次只重算实际写入的命中）。
    assert rows["2"].answer_status == AnswerStatus.PRESENT


async def test_answer_status_falls_back_to_missing_when_only_analysis_is_written(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """R18：只带解析（``answer=""``）的命中写过之后，答案仍为空 → 状态必须落回 ``MISSING``。

    题 1 种成 ``PRESENT`` + 空答案（模型默认值），重算读的是**写入后**的最终 ``answer``：
    解析写上去了、答案依旧是空，所以状态必须从 ``PRESENT`` 翻成 ``MISSING``。这条守的是
    "重算读最终文本"而不是"重算拍脑袋跟着旧状态"。
    """
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    async with session_factory() as session:
        question = await session.get(Question, seeded_questions.questions[0].id)
        assert question is not None
        question.answer_status = AnswerStatus.PRESENT
        await session.commit()

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="", analysis="详细解析")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert [match["answerText"] for match in body["matches"]] == [""]
    assert [match["analysisText"] for match in body["matches"]] == ["详细解析"]

    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["1"].answer == ""
    assert rows["1"].analysis == "详细解析"
    assert rows["1"].answer_status == AnswerStatus.MISSING


async def test_final_overwrite_overwrites_non_approved(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """``overwrite=true`` 覆盖非 approved 题的现有答案（硬伤 #3 的"允许覆盖"那一半）。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    # 题 2 变成 pending 且已有一个人工填的答案。
    async with session_factory() as session:
        question = await session.get(Question, seeded_questions.questions[1].id)
        assert question is not None
        question.answer = "旧的答案"
        question.analysis = "旧的解析"
        question.status = QuestionStatus.PENDING
        await session.commit()

    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    scripted_model["current"] = _scripted(_model_text(_entry("2", answer="新的答案")))

    # 先证明默认**不**覆盖：overwrite 缺省 false 时题 2 保持原样。
    default_run = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )
    assert default_run.status_code == 200, default_run.text
    assert (await _answer_map(session_factory, seeded_questions.document.id))["2"] == "旧的答案"

    # 再开 overwrite：这次写进去了。
    overwrite_run = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
        import_id=UUID(default_run.json()["importId"]),
        overwrite=True,
    )
    assert overwrite_run.status_code == 200, overwrite_run.text
    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["2"].answer == "新的答案"
    # 这条命中只带回答案、没带解析 → 解析保持原样（逐字移植旧实现的 CASE WHEN 半更新语义）。
    assert rows["2"].analysis == "旧的解析"
    assert rows["2"].answer_status == AnswerStatus.PRESENT


async def test_final_overwrite_true_still_protects_approved(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """**已 approved 题的现有答案永不被覆盖**——哪怕显式传了 ``overwrite=true``。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    async with session_factory() as session:
        question = await session.get(Question, seeded_questions.questions[0].id)
        assert question is not None
        question.answer = "人工校对的答案"
        await session.commit()
    assert seeded_questions.questions[0].status == QuestionStatus.APPROVED

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="模型猜的答案")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
        overwrite=True,
    )

    assert response.status_code == 200, response.text
    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["1"].answer == "人工校对的答案"
    assert rows["1"].answer_status == AnswerStatus.PRESENT
    # 题 1 已答 → 不在"仍缺答案"里。
    assert "1" not in response.json()["missingNumbers"]


async def test_leading_zero_number_matches_the_plain_number(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """模型回抽的 ``"01"`` 命中题号 ``"1"``（归一化，硬伤 #2 的一半）。命中集里回显的是
    目标题的原题号（``"1"``），不是模型说的那个串。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(_model_text(_entry("01", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert [match["number"] for match in body["matches"]] == ["1"]
    assert body["unknownNumbers"] == []
    assert (await _answer_map(session_factory, seeded_questions.document.id))["1"] == "答案一"


# ── 跨页同题合并（review fix round 1）───────────────────────────


@pytest.mark.parametrize(
    ("answer_page", "analysis_page"),
    [(3, 4), (4, 3)],
    ids=["answer-on-page-3", "answer-on-page-4"],
)
async def test_cross_page_duplicate_merges_answer_and_analysis_into_one_match(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
    answer_page: int,
    analysis_page: int,
) -> None:
    """同一道题跨两页各回一条抽取项（一页只有答案、另一页只有解析）→ 回前端的 ``matches``
    只有**一条**，且 ``final`` 默认写库后题目同时带上答案与解析。

    这是"一页一次模型调用"在生产里最常见的代价：答案与解析分印在相邻两页。修复前
    ``matches`` 会有两条同 ``questionId`` 的命中，且默认 ``overwrite=false`` 下第二条（解析）
    会被"现有答案已非空"的写库门槛挡掉、静默丢失（响应却仍列出它）。

    参数化的两个页序 = 控制器的 (a) 答案在前 / (b) 答案在后，断言完全相同——结果与页序无关。
    """
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory,
        memory_storage,
        tenant_id=seeded_teacher.home_tenant.id,
        page_numbers=(3, 4),
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    question_id = str(seeded_questions.questions[0].id)

    # 先非 final 收下"只有解析"的那一页（换一次牌面），再 final 收下"只有答案"的那一页。
    # 累积按页替换，第一步收下的页不会被第二步覆盖（第二步只提交另一页）。
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="", analysis="详细解析")))
    first = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[analysis_page],
        final=False,
    )
    assert first.status_code == 200, first.text

    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="A", analysis="")))
    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[answer_page],
        final=True,
        import_id=UUID(first.json()["importId"]),
    )
    assert response.status_code == 200, response.text
    body = response.json()

    # 回前端的命中：这道题只有一条，且答案与解析都在（不是答案一条、解析一条）。
    matches = [match for match in body["matches"] if match["questionId"] == question_id]
    assert len(matches) == 1
    assert matches[0]["answerText"] == "A"
    assert matches[0]["analysisText"] == "详细解析"

    # 数据库终态：答案与解析都写进去了，且不随页序变化。
    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["1"].answer == "A"
    assert rows["1"].analysis == "详细解析"
    assert rows["1"].answer_status == AnswerStatus.PRESENT


# ── 跨节同题号 + 人工绑定（硬伤 #5）────────────────────────────


async def _seed_second_section(
    session_factory: SessionFactory, seeded_questions: SeededQuestions
) -> Question:
    """给目标卷再加一节、再加一道同号的题——"跨节同题号"这个场景的最小造法。"""
    async with session_factory() as session:
        section = DocumentSection(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            ordinal=2,
            label="第二节",
        )
        session.add(section)
        await session.flush()
        question = Question(
            tenant_id=seeded_questions.document.tenant_id,
            document_id=seeded_questions.document.id,
            section_id=section.id,
            number="1",
            type=seeded_questions.questions[0].type,
            stem="第二道第 1 题",
            page_number=1,
            bbox={"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
            status=QuestionStatus.PENDING,
        )
        session.add(question)
        await session.commit()
        return question


async def test_bind_moves_an_unknown_number_onto_the_chosen_question(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """跨节同题号 → 匹配层绝不猜（``unknownNumbers``）→ 教师 ``bind`` → 该项消失、
    答案落到指定题上。模型没给 ``section``，全卷出现两个 ``"1"``，候选数不是 1。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    other = await _seed_second_section(session_factory, seeded_questions)
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="第二节的答案")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["matches"] == []
    assert body["unknownNumbers"] == ["1"]
    # 一个都没写进去。
    assert set((await _answer_map(session_factory, seeded_questions.document.id)).values()) == {""}

    bound = await client.post(
        f"/documents/{seeded_questions.document.id}/answer-imports/{body['importId']}/bind",
        headers=_auth(token),
        json={"number": "1", "questionId": str(other.id)},
    )
    assert bound.status_code == 200, bound.text
    bound_body = bound.json()
    assert bound_body["unknownNumbers"] == []  # 绑定后该项消失
    assert [match["questionId"] for match in bound_body["matches"]] == [str(other.id)]
    assert bound_body["matches"][0]["answerText"] == "第二节的答案"

    # 答案落到了被绑定的那道题上；同题号的另一道题没动。
    rows = await _questions(session_factory, seeded_questions.document.id)
    landed = [row for row in rows if row.number == "1"]
    assert len(landed) == 2
    assert {row.answer for row in landed} == {"第二节的答案", ""}
    # 「仍缺答案」按**题目**算、按题号去重：第二节那道题补上了，第一节同号那道仍然缺；
    # 目标卷的 2、3 本来就没答案，也不在这次导入的覆盖范围里。
    assert bound_body["missingNumbers"] == ["1", "2", "3"]
    assert bound_body["lowConfidenceNumbers"] == []

    # 绑定持久化在 result_json.binds 里，GET 端点看到同一结果。
    fetched = await client.get(
        f"/documents/{seeded_questions.document.id}/answer-imports/{body['importId']}",
        headers=_auth(token),
    )
    assert fetched.json() == bound_body


async def test_bind_rejects_a_number_outside_the_accumulation(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """绑一个这次导入压根没抽到的题号 → 404，绝不"绑一个空答案上去"。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = created.json()["importId"]

    response = await client.post(
        f"/documents/{seeded_questions.document.id}/answer-imports/{import_id}/bind",
        headers=_auth(token),
        json={"number": "9", "questionId": str(seeded_questions.questions[2].id)},
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert set((await _answer_map(session_factory, seeded_questions.document.id)).values()) == {""}


async def test_bind_rejects_a_question_of_another_document(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """绑到别的文档（甚至别的租户）的题目 → 404。这里用的是另一租户的题。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = created.json()["importId"]

    response = await client.post(
        f"/documents/{seeded_questions.document.id}/answer-imports/{import_id}/bind",
        headers=_auth(token),
        json={"number": "1", "questionId": str(seeded_questions.other_question.id)},
    )
    assert response.status_code == 404, response.text


async def test_bind_rejects_a_same_tenant_question_of_another_document(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """绑到**同租户另一份文档**的题目 → 404。上面那条跨租户用例走的是"租户校验先拦下"，
    这里租户相同、只有 ``Question.document_id == document_id`` 那一比能挡住它——``bind``
    守卫的 ``document_id`` 那一半必须被真正执行到。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    stranger = await _seed_sibling_question(
        session_factory, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = created.json()["importId"]

    response = await client.post(
        f"/documents/{seeded_questions.document.id}/answer-imports/{import_id}/bind",
        headers=_auth(token),
        json={"number": "1", "questionId": str(stranger.id)},
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    # 目标卷里一个题目的答案都没动。
    assert set((await _answer_map(session_factory, seeded_questions.document.id)).values()) == {""}


async def test_bind_does_not_overwrite_an_approved_answer_even_with_overwrite(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """``bind`` 也必须过 ``decide_answer_write``：已 approved 题的现有答案哪怕显式传了
    ``overwrite=true`` 也不许改。上面只测过 ``final`` 路径的保护，绑定路径同样是一条写库路径。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    async with session_factory() as session:
        question = await session.get(Question, seeded_questions.questions[0].id)
        assert question is not None
        question.answer = "人工校对的答案"
        await session.commit()
    assert seeded_questions.questions[0].status == QuestionStatus.APPROVED

    # 模型抽到的是题号 9（累积里有它，bind 才有东西可绑），绑到已有答案的题 1 上。
    scripted_model["current"] = _scripted(_model_text(_entry("9", answer="绑定的答案")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = created.json()["importId"]

    bound = await client.post(
        f"/documents/{seeded_questions.document.id}/answer-imports/{import_id}/bind",
        headers=_auth(token),
        json={
            "number": "9",
            "questionId": str(seeded_questions.questions[0].id),
            "overwrite": True,
        },
    )
    assert bound.status_code == 200, bound.text

    rows = {row.number: row for row in await _questions(session_factory, seeded_questions.document.id)}
    assert rows["1"].answer == "人工校对的答案"  # 纹丝不动
    assert rows["1"].answer_status == AnswerStatus.PRESENT


# ── 跨租户 / 跨文档 404 ────────────────────────────────────────


async def test_cross_tenant_source_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """``sourceDocumentId`` 指向别的租户的文档 → 404（不是 403，不泄露它存不存在）。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=seeded_questions.other_document.id,
        page_numbers=[1],
        final=False,
    )
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"
    assert len(scripted_model["current"].calls) == 0


async def test_cross_tenant_target_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """路径上的目标卷属于别的租户 → 404。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.other_document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    assert response.status_code == 404, response.text


async def test_page_belonging_to_another_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """``pageNumbers`` 里有一页不属于 ``sourceDocumentId`` → 404，一页都不读。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id, page_numbers=(1,)
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1, 7],
        final=False,
    )
    assert response.status_code == 404, response.text
    assert response.json()["extra"]["missingPageNumbers"] == [7]
    assert len(scripted_model["current"].calls) == 0


async def test_import_id_of_another_document_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """拿一份别的试卷的 ``importId`` 打到这条路径上 → 404（不得把答案写到别的卷子）。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = created.json()["importId"]

    # 同一租户的**另一份**目标卷：跨租户校验放行，真正的 `row.document_id != document_id`
    # 那条分支必须自己挡住它。
    sibling = await _seed_sibling_document(
        session_factory, tenant_id=seeded_teacher.home_tenant.id
    )
    other_target = await _batch(
        client,
        token,
        target_document_id=sibling.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
        import_id=UUID(import_id),
    )
    assert other_target.status_code == 404, other_target.text

    fetched = await client.get(
        f"/documents/{sibling.id}/answer-imports/{import_id}",
        headers=_auth(token),
    )
    assert fetched.status_code == 404, fetched.text


async def test_source_document_swapped_on_the_same_import_is_404(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """同一份导入不许中途换答案卷——否则两批页码来自不同的卷子，混进同一个累积。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    first_sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    second_sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id, page_numbers=(1,)
    )
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    created = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=first_sheet.id,
        page_numbers=[1],
        final=False,
    )
    import_id = UUID(created.json()["importId"])

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=second_sheet.id,
        page_numbers=[1],
        final=False,
        import_id=import_id,
    )
    assert response.status_code == 404, response.text


# ── 参数护栏 ───────────────────────────────────────────────────


async def test_image_bytes_in_the_body_are_rejected(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """旧实现把 base64 dataURL 塞进请求体——``extra="forbid"`` 让那条反模式连门都进不来。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await client.post(
        f"/documents/{seeded_questions.document.id}/answer-imports/batches",
        headers=_auth(token),
        json={
            "sourceDocumentId": str(sheet.id),
            "sourceName": "答案卷.pdf",
            "final": False,
            "pageNumbers": [1],
            "images": ["data:image/jpeg;base64,AAAA"],
        },
    )
    assert response.status_code == 422, response.text


async def test_batch_larger_than_the_page_cap_is_422(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """超出 ``MAX_BATCH_PAGES`` → 422（成本护栏：一页一次模型调用）。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=list(range(1, MAX_BATCH_PAGES + 2)),
        final=False,
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_failed"


async def test_empty_page_numbers_is_rejected_by_the_schema(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[],
        final=False,
    )
    assert response.status_code == 422, response.text


# ── 模型：失败、重试、没配置 ───────────────────────────────────


async def test_model_failure_marks_the_row_failed_and_the_same_import_can_retry(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """模型调用抛错 → import 行 ``failed`` + ``error`` 文案 + 原样的类型化错误（带 importId）；
    带同一个 ``importId`` 重试 → 状态复位 ``processing`` 并正常跑完。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = ScriptedModel(raises=ModelError("模型服务炸了"))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    failed = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
    )
    assert failed.status_code == 502, failed.text
    body = failed.json()
    assert body["code"] == "model_error"
    assert body["retryable"] is True
    # 失败响应里带 importId —— 首调就失败时这是客户端唯一能拿到的重试目标。
    import_id = UUID(body["extra"]["importId"])

    row = await _import_row(session_factory, import_id)
    assert row.status.value == "failed"
    assert row.error == "模型服务炸了"
    assert row.result_json is None
    # 题目行一个都没动。
    assert set((await _answer_map(session_factory, seeded_questions.document.id)).values()) == {""}

    # 重试：同一个 importId，状态复位 processing，这次模型正常。
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    retried = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=True,
        import_id=import_id,
    )
    assert retried.status_code == 200, retried.text
    assert retried.json()["status"] == "complete"
    row = await _import_row(session_factory, import_id)
    assert row.status.value == "complete"
    assert row.error is None
    assert (await _answer_map(session_factory, seeded_questions.document.id))["1"] == "答案一"


async def test_unparsable_model_response_is_extraction_protocol_error(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """解不动的响应 → 既有的 ``extraction_protocol_error``（502，可重试），行标 failed。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted("这不是 JSON")
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    assert response.status_code == 502, response.text
    body = response.json()
    assert body["code"] == "extraction_protocol_error"
    assert body["retryable"] is True

    row = await _import_row(session_factory, UUID(body["extra"]["importId"]))
    assert row.status.value == "failed"


async def test_missing_model_configuration_is_model_not_configured(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """一条可用配置都没有 → 既有的 ``model_not_configured``（不新造错误码）。"""
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "model_not_configured"
    row = await _import_row(session_factory, UUID(response.json()["extra"]["importId"]))
    assert row.status.value == "failed"
    # 配置缺失时连模型都没调。
    assert len(scripted_model["current"].calls) == 0


async def test_missing_page_bytes_is_a_retryable_storage_error(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """``pages`` 行在、对象不在（存储抖动）→ ``storage_object_missing``，行标 failed。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    token = mint_token(sub=seeded_teacher.user.casdoor_id)
    # 把页图从存储里删掉，行留着。
    async with session_factory() as session:
        page = (
            await session.execute(select(Page).where(Page.document_id == sheet.id))
        ).scalar_one()
    await memory_storage.delete(page.storage_key, bucket=Bucket.DOCUMENTS)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "storage_object_missing"
    assert len(scripted_model["current"].calls) == 0


# ── 送到模型的东西 ─────────────────────────────────────────────


async def test_the_prompt_gets_the_answer_sheet_page_and_the_target_question_list(
    client: AsyncClient,
    mint_token: MintTokenFn,
    seeded_teacher: SeededTeacher,
    seeded_questions: SeededQuestions,
    session_factory: SessionFactory,
    memory_storage: InMemoryStorage,
    scripted_model: dict[str, ScriptedModel],
) -> None:
    """一次调用 = 一页图 + 目标卷题目清单 + 本批页码；图是 ``ModelImage``（base64 在
    ``ModelCallRequest`` 里，不是 HTTP body 里），且带答案卷专属的标签文案。"""
    await _seed_profile(session_factory, tenant_id=PLATFORM_TENANT_ID)
    sheet = await _seed_answer_sheet(
        session_factory, memory_storage, tenant_id=seeded_teacher.home_tenant.id
    )
    scripted_model["current"] = _scripted(_model_text(_entry("1", answer="答案一")))
    token = mint_token(sub=seeded_teacher.user.casdoor_id)

    response = await _batch(
        client,
        token,
        target_document_id=seeded_questions.document.id,
        source_document_id=sheet.id,
        page_numbers=[1],
        final=False,
    )
    assert response.status_code == 200, response.text

    calls = scripted_model["current"].calls
    assert len(calls) == 1
    request = calls[0]
    assert request.system == ANSWER_IMPORT_SYSTEM_PROMPT
    assert len(request.images) == 1
    image = request.images[0]
    assert image.media_type == "image/jpeg"
    assert image.label.startswith("下面是答案文件《答案卷.pdf》的第 1 页")
    assert image.data_base64  # 页图真的读进来了
    # 题目清单：三条题的题号 + 节名都对上了。
    assert "sectionLabel" in request.text
    assert "第一节" in request.text
    assert "第 1 页" in request.text
    assert request.json_mode is True
    # 计量：按页记，用途沿用 PAGE_EXTRACTION（没有 answer_import 这个成员）。
    assert request.meter.page_number == 1
