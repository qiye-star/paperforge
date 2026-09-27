"""识题后的学科判定 + 标签分类（docs/rebuild/10d §四，决策 27/28/30）——断网可跑。"""

from __future__ import annotations

import json
from uuid import UUID, uuid4

from pydantic import SecretStr

from jianti_adapters.models.fake import ScriptedModel
from jianti_domains.ingestion.classification import (
    CONFIDENCE_THRESHOLD,
    ClassificationInput,
    ClassificationOutcome,
    QuestionInput,
    SectionInput,
    TagAssignment,
    classify_document,
    decide_section_subject,
    parse_subject_response,
    parse_tag_response,
    split_by_confidence,
    vocabulary_for,
)
from jianti_domains.model_calls import (
    ModelPrices,
    ModelProfileScope,
    ModelProtocol,
    ResolvedModelProfile,
    TokenUsage,
    UsagePurpose,
)
from jianti_domains.ports import ModelCallResult
from jianti_domains.taxonomy import preset_tags


def _profile() -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=ModelProtocol.OPENAI_CHAT_COMPLETIONS,
        scope=ModelProfileScope.PLATFORM,
        base_url="https://example.invalid",
        model="m",
        api_key=SecretStr("sk-test"),
        timeout_seconds=30.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _result(payload: object) -> ModelCallResult:
    return ModelCallResult(
        text=json.dumps(payload, ensure_ascii=False), usage=TokenUsage(), profile_id=uuid4(), model="m"
    )


# ── 纯函数 ───────────────────────────────────────────────────────────


def test_subject_response_keeps_only_listed_subjects_and_known_ordinals() -> None:
    raw = json.dumps(
        {
            "sections": [
                {"ordinal": 1, "subject": "英语"},
                {"ordinal": 2, "subject": "文言文"},  # 不在 10 个学科里
                {"ordinal": 9, "subject": "数学"},  # 不认识的 ordinal
                {"ordinal": 1, "subject": "数学"},  # 重复：取第一次
                {"ordinal": 3, "subject": None},
            ]
        },
        ensure_ascii=False,
    )
    assert parse_subject_response(raw, {1, 2, 3}) == {1: "英语"}


def test_subject_response_tolerates_code_fences_and_garbage() -> None:
    fenced = '```json\n{"sections":[{"ordinal":2,"subject":"语文"}]}\n```'
    assert parse_subject_response(fenced, {2}) == {2: "语文"}
    assert parse_subject_response("不是 JSON", {1}) == {}


def test_decide_section_subject() -> None:
    assert decide_section_subject("英语", None) == ("英语", False)
    assert decide_section_subject(None, "语文") == ("语文", False)
    assert decide_section_subject("数学", "数学") == ("数学", False)
    # 不一致：取模型的，但交给教师确认（决策 30）。
    assert decide_section_subject("数学", "科学") == ("科学", True)


def test_vocabulary_is_presets_then_custom_without_duplicates() -> None:
    presets = preset_tags("数学", "primary")
    vocabulary = vocabulary_for("数学", "primary", ["行程问题", presets[0], "  "])
    assert vocabulary == (*presets, "行程问题")


def test_tag_response_drops_out_of_vocabulary_indexes_and_unknown_keys() -> None:
    q1, q2 = uuid4(), uuid4()
    vocabulary = ("分数", "方程", "几何", "统计")
    raw = json.dumps(
        {
            "questions": [
                {
                    "id": "q1",
                    "tags": [
                        {"tag": 2, "confidence": 0.95, "reason": "列方程"},
                        {"tag": 99, "confidence": 0.9},  # 越界：丢弃
                        {"tag": "2", "confidence": 0.9},  # 不是整数：丢弃
                        {"tag": 2, "confidence": 0.5},  # 同名取置信度高的
                        {"tag": 1},  # 没有置信度：丢弃
                    ],
                },
                {"id": "q9", "tags": [{"tag": 1, "confidence": 0.9}]},  # 不认识的题：丢弃
                {
                    "id": "q2",
                    "tags": [
                        {"tag": t, "confidence": c} for t, c in ((1, 0.4), (2, 0.9), (3, 0.8), (4, 1.7))
                    ],
                },
            ]
        },
        ensure_ascii=False,
    )
    assignments, dropped = parse_tag_response(raw, {"q1": q1, "q2": q2}, vocabulary)
    by_question: dict[UUID, list[tuple[str, float]]] = {}
    for item in assignments:
        by_question.setdefault(item.question_id, []).append((item.name, item.confidence))
    assert by_question[q1] == [("方程", 0.95)]
    # 至多 3 个，按置信度从高到低；置信度钳到 [0, 1]。
    assert by_question[q2] == [("统计", 1.0), ("方程", 0.9), ("几何", 0.8)]
    assert dropped == 4


def test_split_by_confidence_uses_the_threshold() -> None:
    qid = uuid4()
    high = TagAssignment(qid, "方程", CONFIDENCE_THRESHOLD, "")
    low = TagAssignment(qid, "几何", CONFIDENCE_THRESHOLD - 0.01, "")
    assert split_by_confidence([high, low]) == ([high], [low])


# ── 编排 ─────────────────────────────────────────────────────────────


class _FakeRepo:
    def __init__(self, data: ClassificationInput) -> None:
        self.data = data
        self.applied: list[ClassificationOutcome] = []

    async def load_classification_input(self) -> ClassificationInput:
        return self.data

    async def apply_classification(self, outcome: ClassificationOutcome) -> None:
        self.applied.append(outcome)


def _question(section_id: UUID, number: str, *, locked: bool = False) -> QuestionInput:
    return QuestionInput(
        id=uuid4(),
        section_id=section_id,
        number=number,
        stem=f"第 {number} 题的题干",
        options=("A. 1", "B. 2"),
        answer="A",
        locked=locked,
    )


async def test_classify_document_decides_subjects_then_tags_per_section() -> None:
    english = SectionInput(id=uuid4(), ordinal=1, label="英语部分", subject="英语", is_question_section=True)
    chinese = SectionInput(
        id=uuid4(), ordinal=2, label="第2节（结构推断）", subject=None, is_question_section=True
    )
    notes = SectionInput(id=uuid4(), ordinal=3, label="考生须知", subject=None, is_question_section=False)
    e1, e2_locked = _question(english.id, "1"), _question(english.id, "2", locked=True)
    c1 = _question(chinese.id, "1")
    repo = _FakeRepo(
        ClassificationInput(
            grade="六年级",
            sections=(english, chinese, notes),
            questions=(e1, e2_locked, c1),
            custom_vocabulary={"语文": ("文言实词",)},
        )
    )
    chinese_vocabulary = vocabulary_for("语文", "primary", ("文言实词",))
    model = ScriptedModel(
        results=[
            _result({"sections": [{"ordinal": 1, "subject": "英语"}, {"ordinal": 2, "subject": "语文"}]}),
            _result({"questions": [{"id": "q1", "tags": [{"tag": 1, "confidence": 0.9, "reason": "词汇"}]}]}),
            _result(
                {
                    "questions": [
                        {
                            "id": "q1",
                            "tags": [
                                {"tag": len(chinese_vocabulary), "confidence": 0.8, "reason": "文言词义"},
                                {"tag": 1, "confidence": 0.3, "reason": "沾边"},
                            ],
                        }
                    ]
                }
            ),
        ]
    )

    outcome = await classify_document(repo=repo, model=model, profile=_profile(), document_id=uuid4())

    assert repo.applied == [outcome]
    assert outcome.calls == 3
    assert [(d.section_id, d.subject, d.needs_review) for d in outcome.subjects] == [
        (english.id, "英语", False),
        (chinese.id, "语文", False),
    ]
    assert [(a.question_id, a.name) for a in outcome.applied] == [
        (e1.id, preset_tags("英语", "primary")[0]),
        (c1.id, "文言实词"),
    ]
    assert [(a.question_id, a.name) for a in outcome.suggestions] == [(c1.id, chinese_vocabulary[0])]
    # 标签调用只带没锁定的题；每次调用都记在 tagging 用途上、json_mode、temperature=0、不计页。
    assert "第 2 题" not in model.calls[1].text
    for call in model.calls:
        assert (call.meter.purpose, call.json_mode, call.temperature, call.meter.page_count) == (
            UsagePurpose.TAGGING,
            True,
            0.0,
            0,
        )


async def test_classify_document_skips_tagging_when_the_subject_is_unknown() -> None:
    section = SectionInput(id=uuid4(), ordinal=1, label="第1节", subject=None, is_question_section=True)
    repo = _FakeRepo(
        ClassificationInput(grade=None, sections=(section,), questions=(_question(section.id, "1"),))
    )
    model = ScriptedModel(results=[_result({"sections": [{"ordinal": 1, "subject": None}]})])

    outcome = await classify_document(repo=repo, model=model, profile=_profile(), document_id=uuid4())

    assert outcome.calls == 1
    assert outcome.applied == () and outcome.suggestions == ()
    assert [(d.subject, d.needs_review) for d in outcome.subjects] == [(None, False)]


async def test_classify_document_without_questions_makes_no_calls() -> None:
    repo = _FakeRepo(ClassificationInput(grade=None, sections=(), questions=()))
    model = ScriptedModel()
    outcome = await classify_document(repo=repo, model=model, profile=_profile(), document_id=uuid4())
    assert outcome.calls == 0 and model.calls == ()
