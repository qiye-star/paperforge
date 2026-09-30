"""识题之后的「学科判定 + 标签分类」——docs/rebuild/10d §四（决策 27/28/30）。

识题主调用只做**抄录**（提示词明确禁止凭常识补写），学科与知识点标签是**判断**。两件事分成两次
调用，识题提示词不被分类要求稀释，分类也能在词表变化后单独重跑。分类是纯文本调用、非流式、
``json_mode``（协议支持时走 ``response_format``；识题主调用是逐行事件流，不适用结构化输出）、
``temperature=0``。

**防幻觉的三条硬约束**：

1. 学科只能是 ``taxonomy.SUBJECTS`` 的 10 个取值之一，其它一律当没判出来。
2. 标签由模型给**词表编号**，不给名字——编号越界直接丢弃并计数；名字由本模块按编号查回，
   模型没有机会"发明"一个词表里没有的标签。
3. 置信度 ≥ 0.7 才直接挂上（``question_tags.source = ai``），否则只进「AI 建议」，由教师决定。

**不碰教师的决定**：已经有标签的题整题跳过（``QuestionInput.locked``）——approved 不算锁，识题当下的
approved 绝大多数是本次两路一致自动入库的；
学科与路径 A 候选不一致时取模型的判断但标 ``needs_review``，由教师在节标题上确认。

零 IO：模型与数据库都经 Port 注入，``tests/unit`` 用 ``ScriptedModel`` + 假仓储跑通。
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final, Protocol
from uuid import UUID

from jianti_domains.model_calls import ModelCallRequest, ResolvedModelProfile, UsageContext, UsagePurpose
from jianti_domains.ports import ModelPort
from jianti_domains.taxonomy import SUBJECTS, EducationStage, is_subject, preset_tags, stage_from_grade

#: 置信度门槛：≥ 这个值直接挂上，低于它只作「AI 建议」（决策 28）。
CONFIDENCE_THRESHOLD: Final = 0.7
#: 每道题最多几个标签——标签是给检索与归类用的短词，挂太多等于没挂。
MAX_TAGS_PER_QUESTION: Final = 3
#: 每次标签调用最多带几道题：题干截断后一批 20 题的输入约 2~4k token，输出也在可控范围。
BATCH_SIZE: Final = 20
#: 学科判定时每节取前几题做样本。
SUBJECT_SAMPLE_SIZE: Final = 5
_STEM_SAMPLE_CHARS: Final = 120
_STEM_TAG_CHARS: Final = 240
_OPTION_TAG_CHARS: Final = 60
_REASON_CHARS: Final = 60

SUBJECT_SYSTEM_PROMPT: Final = (
    "你是中小学试卷的学科判定助手。给你一份试卷里若干分节的名称和前几道题的题干，判断每一节属于"
    "哪个学科。学科只能从给定清单里选一个，看不出来就给 null，不要猜。只输出 JSON，不要任何解释。"
)

TAG_SYSTEM_PROMPT: Final = (
    "你是中小学题目的知识点标注助手。给你一个带编号的知识点词表和若干道题，为每道题从词表里选出"
    f"最贴切的知识点，至多 {MAX_TAGS_PER_QUESTION} 个，只能填词表里的编号，不许自造知识点；没有合适的"
    "就给空数组。每个知识点给一个 0~1 的置信度和不超过 20 字的理由。置信度的含义："
    "0.9 以上＝这道题明确就是在考查这个知识点；0.7~0.9＝主要考查它；0.5~0.7＝有关联但不是重点；"
    "低于 0.5 的不要输出。只输出 JSON，不要任何解释。"
)


@dataclass(frozen=True, slots=True)
class SectionInput:
    id: UUID
    ordinal: int
    label: str
    #: 当前入库的学科——识题刚结束时就是路径 A（或旧协议下视觉）给出的候选。
    subject: str | None
    is_question_section: bool


@dataclass(frozen=True, slots=True)
class QuestionInput:
    id: UUID
    section_id: UUID
    number: str
    stem: str
    options: tuple[str, ...]
    answer: str
    #: 已经有标签：整题跳过，不给它打任何标签/建议（approved 不算锁，见模块 docstring）。
    locked: bool


@dataclass(frozen=True, slots=True)
class ClassificationInput:
    grade: str | None
    sections: tuple[SectionInput, ...]
    questions: tuple[QuestionInput, ...]
    #: 学科 → 本租户在 ``tag_catalog`` 里自定义追加的标签名（系统预置之外的部分）。
    custom_vocabulary: Mapping[str, tuple[str, ...]] = field(default_factory=dict)
    #: 学科 → 目录里已停用（且没有同名在用行）的标签名，从词表中剔除（阶段 14 D2）。
    retired_vocabulary: Mapping[str, tuple[str, ...]] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class SectionSubjectDecision:
    section_id: UUID
    subject: str | None
    needs_review: bool


@dataclass(frozen=True, slots=True)
class TagAssignment:
    question_id: UUID
    name: str
    confidence: float
    reason: str


@dataclass(frozen=True, slots=True)
class ClassificationOutcome:
    subjects: tuple[SectionSubjectDecision, ...]
    applied: tuple[TagAssignment, ...]
    suggestions: tuple[TagAssignment, ...]
    #: 模型给出了词表外编号/不认识的题目 key 的次数——只作诊断计数，不影响结果。
    dropped: int
    calls: int


class ClassificationRepositoryPort(Protocol):
    async def load_classification_input(self) -> ClassificationInput: ...

    async def apply_classification(self, outcome: ClassificationOutcome) -> None: ...


# ── 纯函数：提示词、解析、判定 ───────────────────────────────────────


def _clip(text: str, limit: int) -> str:
    compact = re.sub(r"\s+", " ", text).strip()
    return compact if len(compact) <= limit else compact[: limit - 1] + "…"


def build_subject_prompt(sections: Sequence[SectionInput], questions: Sequence[QuestionInput]) -> str:
    by_section: dict[UUID, list[QuestionInput]] = {}
    for question in questions:
        by_section.setdefault(question.section_id, []).append(question)
    lines = [f"学科清单：{json.dumps(list(SUBJECTS), ensure_ascii=False)}", "", "分节："]
    for section in sections:
        samples = by_section.get(section.id, [])[:SUBJECT_SAMPLE_SIZE]
        lines.append(f"- ordinal={section.ordinal} 节名「{section.label}」")
        lines.extend(f"  {sample.number}. {_clip(sample.stem, _STEM_SAMPLE_CHARS)}" for sample in samples)
    lines += [
        "",
        '输出格式：{"sections":[{"ordinal":1,"subject":"英语"}]}，每个 ordinal 恰好出现一次；'
        "subject 必须是学科清单里的原词或 null。",
    ]
    return "\n".join(lines)


def _load_json_object(raw: str) -> Mapping[str, Any] | None:
    """容忍模型把 JSON 包在 ```json 代码块里；解析不出对象就返回 ``None``（当作这次没判出来）。"""
    text = raw.strip()
    fenced = re.match(r"^```(?:json)?\s*(.*?)\s*```$", text, re.S)
    if fenced:
        text = fenced.group(1)
    try:
        value = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            return None
        try:
            value = json.loads(text[start : end + 1])
        except (json.JSONDecodeError, ValueError):
            return None
    return value if isinstance(value, Mapping) else None


def parse_subject_response(raw: str, ordinals: set[int]) -> dict[int, str]:
    """ordinal → 学科。不在清单里的学科、不认识的 ordinal、重复的 ordinal（取第一次）一律丢弃。"""
    payload = _load_json_object(raw)
    items = payload.get("sections") if payload is not None else None
    result: dict[int, str] = {}
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, Mapping):
            continue
        ordinal, subject = item.get("ordinal"), item.get("subject")
        if isinstance(ordinal, bool) or not isinstance(ordinal, int) or ordinal not in ordinals:
            continue
        if ordinal in result or not is_subject(subject):
            continue
        result[ordinal] = str(subject)
    return result


def decide_section_subject(candidate: str | None, model_subject: str | None) -> tuple[str | None, bool]:
    """(最终学科, 是否需要教师确认)。

    模型没判出来 → 保持候选；没有候选 → 用模型的；两者一致 → 一致；**不一致 → 取模型的并标待确认**
    （模型看的是题目语义，路径 A 的候选来自字符比例/关键词这类启发式，但两者冲突时最终由教师拍板）。
    """
    if model_subject is None:
        return candidate, False
    if candidate is None or candidate == model_subject:
        return model_subject, False
    return model_subject, True


def vocabulary_for(
    subject: str, stage: EducationStage, custom: Sequence[str] = (), retired: Sequence[str] = ()
) -> tuple[str, ...]:
    """系统预置（``taxonomy.preset_tags``）∪ 目录追加（平台 + 本租户），保序去重，再去掉已停用的名字。

    ``retired``（阶段 14 D2）：``tag_catalog`` 里被停用的标签名；只影响词表，题上已有的标签不变。
    """
    extra = [name.strip() for name in custom if name.strip()]
    hidden = {name.strip() for name in retired}
    return tuple(name for name in dict.fromkeys([*preset_tags(subject, stage), *extra]) if name not in hidden)


def build_tag_prompt(
    subject: str, vocabulary: Sequence[str], batch: Sequence[tuple[str, QuestionInput]]
) -> str:
    lines = [f"学科：{subject}", "知识点词表（编号: 名称）："]
    lines.extend(f"{index}: {name}" for index, name in enumerate(vocabulary, start=1))
    lines += ["", "题目："]
    for key, question in batch:
        lines.append(f"[{key}] {_clip(question.stem, _STEM_TAG_CHARS)}")
        lines.extend(f"    {_clip(option, _OPTION_TAG_CHARS)}" for option in question.options)
        if question.answer.strip():
            lines.append(f"    答案：{_clip(question.answer, _OPTION_TAG_CHARS)}")
    lines += [
        "",
        '输出格式：{"questions":[{"id":"q1","tags":[{"tag":3,"confidence":0.9,"reason":"考查分数加减"}]}]}；'
        "id 用题目方括号里的编号，tag 只能是词表编号。",
    ]
    return "\n".join(lines)


def _confidence(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    number = float(value)
    if not math.isfinite(number):
        return None
    return min(1.0, max(0.0, number))


def parse_tag_response(
    raw: str, keys: Mapping[str, UUID], vocabulary: Sequence[str]
) -> tuple[list[TagAssignment], int]:
    """(每道题 ≤ 3 个去重后的标签, 被丢弃的条目数)。

    丢弃：不认识的题目 key、非整数或越界的词表编号、没有置信度的条目、同一题重复的标签。
    同一题超过 3 个时按置信度从高到低取前 3 个。
    """
    payload = _load_json_object(raw)
    items = payload.get("questions") if payload is not None else None
    dropped = 0
    per_question: dict[UUID, dict[str, TagAssignment]] = {}
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, Mapping):
            dropped += 1
            continue
        question_id = keys.get(str(item.get("id")))
        tags = item.get("tags")
        if question_id is None or not isinstance(tags, list):
            dropped += 1
            continue
        chosen = per_question.setdefault(question_id, {})
        for tag in tags:
            index = tag.get("tag") if isinstance(tag, Mapping) else None
            confidence = _confidence(tag.get("confidence")) if isinstance(tag, Mapping) else None
            if (
                isinstance(index, bool)
                or not isinstance(index, int)
                or not 1 <= index <= len(vocabulary)
                or confidence is None
            ):
                dropped += 1
                continue
            name = vocabulary[index - 1]
            reason = tag.get("reason") if isinstance(tag, Mapping) else None
            previous = chosen.get(name)
            if previous is None or confidence > previous.confidence:
                chosen[name] = TagAssignment(
                    question_id=question_id,
                    name=name,
                    confidence=confidence,
                    reason=_clip(str(reason), _REASON_CHARS) if isinstance(reason, str) else "",
                )
    result: list[TagAssignment] = []
    for chosen in per_question.values():
        ranked = sorted(chosen.values(), key=lambda assignment: -assignment.confidence)
        result.extend(ranked[:MAX_TAGS_PER_QUESTION])
    return result, dropped


def split_by_confidence(
    assignments: Sequence[TagAssignment],
) -> tuple[list[TagAssignment], list[TagAssignment]]:
    """(直接挂上的, 只作建议的)——门槛 ``CONFIDENCE_THRESHOLD``。"""
    applied = [item for item in assignments if item.confidence >= CONFIDENCE_THRESHOLD]
    suggested = [item for item in assignments if item.confidence < CONFIDENCE_THRESHOLD]
    return applied, suggested


# ── 编排 ─────────────────────────────────────────────────────────────


def _request(profile: ResolvedModelProfile, system: str, text: str, document_id: UUID) -> ModelCallRequest:
    return ModelCallRequest(
        profile=profile,
        system=system,
        text=text,
        meter=UsageContext(purpose=UsagePurpose.TAGGING, document_id=document_id, page_count=0),
        json_mode=True,
        temperature=0.0,
    )


async def classify_document(
    *,
    repo: ClassificationRepositoryPort,
    model: ModelPort,
    profile: ResolvedModelProfile,
    document_id: UUID,
) -> ClassificationOutcome:
    """判学科 → 逐节打标签 → 一次性落库。

    模型调用或落库抛出的异常原样上抛——调用方（worker）负责吞掉并记日志，分类失败绝不能影响
    识题本身的结果。单次调用的**输出**解析不出来不算异常，当作这次没判出来（学科保持候选、这批
    题没有标签）。
    """
    data = await repo.load_classification_input()
    sections = [section for section in data.sections if section.is_question_section]
    section_ids = {section.id for section in sections}
    questions = [question for question in data.questions if question.section_id in section_ids]
    if not sections or not questions:
        return ClassificationOutcome(subjects=(), applied=(), suggestions=(), dropped=0, calls=0)

    calls = 0
    subject_result = await model.complete(
        _request(profile, SUBJECT_SYSTEM_PROMPT, build_subject_prompt(sections, questions), document_id)
    )
    calls += 1
    model_subjects = parse_subject_response(subject_result.text, {section.ordinal for section in sections})

    decisions: list[SectionSubjectDecision] = []
    for section in sections:
        subject, needs_review = decide_section_subject(section.subject, model_subjects.get(section.ordinal))
        decisions.append(
            SectionSubjectDecision(section_id=section.id, subject=subject, needs_review=needs_review)
        )

    stage = stage_from_grade(data.grade)
    assignments: list[TagAssignment] = []
    dropped = 0
    subject_by_section = {decision.section_id: decision.subject for decision in decisions}
    for section in sections:
        subject = subject_by_section.get(section.id)
        if subject is None:
            continue
        vocabulary = vocabulary_for(
            subject,
            stage,
            data.custom_vocabulary.get(subject, ()),
            data.retired_vocabulary.get(subject, ()),
        )
        pending = [q for q in questions if q.section_id == section.id and not q.locked]
        for start in range(0, len(pending), BATCH_SIZE):
            chunk = pending[start : start + BATCH_SIZE]
            batch = [(f"q{index + 1}", question) for index, question in enumerate(chunk)]
            prompt = build_tag_prompt(subject, vocabulary, batch)
            result = await model.complete(_request(profile, TAG_SYSTEM_PROMPT, prompt, document_id))
            calls += 1
            keys = {key: question.id for key, question in batch}
            parsed, batch_dropped = parse_tag_response(result.text, keys, vocabulary)
            assignments.extend(parsed)
            dropped += batch_dropped

    applied, suggested = split_by_confidence(assignments)
    outcome = ClassificationOutcome(
        subjects=tuple(decisions),
        applied=tuple(applied),
        suggestions=tuple(suggested),
        dropped=dropped,
        calls=calls,
    )
    await repo.apply_classification(outcome)
    return outcome


__all__ = [
    "BATCH_SIZE",
    "CONFIDENCE_THRESHOLD",
    "MAX_TAGS_PER_QUESTION",
    "SUBJECT_SYSTEM_PROMPT",
    "TAG_SYSTEM_PROMPT",
    "ClassificationInput",
    "ClassificationOutcome",
    "ClassificationRepositoryPort",
    "QuestionInput",
    "SectionInput",
    "SectionSubjectDecision",
    "TagAssignment",
    "build_subject_prompt",
    "build_tag_prompt",
    "classify_document",
    "decide_section_subject",
    "parse_subject_response",
    "parse_tag_response",
    "split_by_confidence",
    "vocabulary_for",
]
