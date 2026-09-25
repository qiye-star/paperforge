"""答案卷补充导入的纯匹配规则（无端点、无 IO）。

规格：``docs/rebuild/10-教师端-导入与审核.md`` §2.6 与其「五个硬伤」表；
旧实现（只读参考）：``app/api/documents/[documentId]/answers/route.ts``。这里逐条修掉该实现
在匹配与写入上的技术债——它拿一个普通 JSON body、用 ``String(number).trim()`` 做精确相等、
且「必须先有 approved 题目否则 409」。

## 五条与本模块相关的规则（每条都对应一个硬伤或一条验收）

1. **题号归一化**（硬伤 #2 的一半）：去首尾空白、全角数字转半角、去前导零。非法题号（如
   ``"5-1"``）**原样返回**——匹配层不试图「修好」它，非法性属于 ``integrity.py`` 的职责。
2. **按节匹配、不串号**（硬伤 #2 的另一半）：抽取项带了节信息就只在该节内找；没带就在全卷找
   且**恰好一个候选**才接受，多个候选（不同节的同号题）绝不猜。
3. **不分 status**（硬伤 #1）：匹配对全部题目一视同仁，去掉旧实现「仅 approved」的硬门槛。
4. **四类分区**（验收 52）：``matches`` / ``low_confidence_numbers`` / ``unknown_numbers`` /
   ``missing_numbers``，顺序按输入稳定，便于断言与前端逐批累计。
5. **写不写**（硬伤 #3 + 规格「绝不覆盖已 approved 题目的现有答案」）：见
   ``decide_answer_write``——默认只填空，且已审核题目的现有答案永不被静默改写。
6. **置信度**：clamp 到 ``[0, 1]``；``NaN`` / 非数字 / ``None`` 一律按 ``0.0``——旧实现
   ``Math.max(0, Math.min(1, Number(x ?? 0)))`` 对 ``NaN`` 会**原样返回 NaN**（min/max 遇 NaN
   不成立），这条是修掉那半个 bug 之后的语义。

答案卷 PDF 落盘（硬伤 #4）与三个端点、import 行生命周期是 T5B 的事——这个模块刻意不碰
SQLAlchemy、httpx 或任何框架对象，好让 ``tests/unit/`` 断网可跑。

## 一处必须说明的接口裁定：节身份用 ``section_id`` 而非 label/subject

规则 2 的文字是「按节的 label / subject 归一化后比较」，但冻结的 ``TargetQuestion`` 只带
``section_id: UUID``，没有 label/subject 字段（brief 明确禁止增字段）。因此本模块能比较的
**唯一**节身份就是 ``section_id`` 本身：``ExtractedAnswer.section`` 与 ``str(question.section_id)``
各自做「去空白 + 全角数字转半角 + casefold」后比较。谁把模型给的节名解析成 ``section_id`` 是
调用方（T5B）的职责——它在同一次查询里本来就能拿到 ``document_sections.label``/``subject``，
而本模块保持对「节身份是什么类型」完全无知（Python 层面 ``str()`` 对 UUID 与字符串都成立）。
若将来产品要求本模块直接吃 label，需要给 ``TargetQuestion`` 增加 label/subject 字段——那是一次
冻结接口变更，不在 T5A 范围内，见 task-5a-report.md「歧义」一节。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final
from uuid import UUID

from jianti_domains.enums import QuestionStatus

#: 旧实现 ``answer_matching`` 线上写死的低置信线（``route.ts`` 的 ``< 0.82``），原样移植为具名常量。
LOW_CONFIDENCE_THRESHOLD: Final[float] = 0.82

#: 全角数字（U+FF10–U+FF19）→ 半角 ASCII。只转数字，不碰其它全角字符——规则 1 只要求数字。
#: 用显式映射而不是 ``unicodedata.normalize("NFKC", ...)``：后者会把 ``"①"`` 也折成 ``"1"``、
#: 把 ``"½"`` 折成 ``"1⁄2"``，远超「全角数字转半角」的授权范围。
_FULLWIDTH_DIGITS: Final = str.maketrans(
    {chr(0xFF10 + offset): chr(0x30 + offset) for offset in range(10)}
)


@dataclass(frozen=True, slots=True)
class TargetQuestion:
    """目标卷里一道待补答案的题目（调用方从 questions 联查 document_sections 拼装）。"""

    question_id: UUID
    section_id: UUID
    number: str  # 原样题号（可能 "01"、"5-1"）
    answer: str  # 现有答案（可能空串）
    status: QuestionStatus  # pending | approved | needs_attention


@dataclass(frozen=True, slots=True)
class ExtractedAnswer:
    """答案页模型回抽的一条答案（未归一化、未 clamp）。"""

    number: str  # 模型回抽的题号，未归一化
    answer: str
    analysis: str
    confidence: float  # 模型给的值，未夹取
    section: str | None = None  # 模型能看出节标题时给的节名/学科；看不出来时为 None


@dataclass(frozen=True, slots=True)
class AnswerMatch:
    """一条成功匹配——``confidence`` 已 clamp 到 ``[0, 1]``。"""

    section_id: UUID
    number: str  # 目标题目的原题号（回显用）
    question_id: UUID
    confidence: float  # 已 clamp 到 [0, 1]
    answer_text: str
    analysis_text: str


@dataclass(frozen=True, slots=True)
class AnswerMatchResult:
    """四类分区（规则 4）：``matches`` 是命中集；``low_confidence_numbers`` 是命中里低于阈值
    的题号；``unknown_numbers`` 是抽到却没匹配上的题号；``missing_numbers`` 是目标卷里仍没有
    答案（现有答案为空且未命中）的题号。全部按输入顺序输出。
    """

    matches: tuple[AnswerMatch, ...]
    low_confidence_numbers: tuple[str, ...]
    unknown_numbers: tuple[str, ...]
    missing_numbers: tuple[str, ...]


def normalize_answer_number(raw: str) -> str:
    """规则 1：去首尾空白、全角数字转半角、去前导零；空串/纯空白返回空串。

    非法题号（``"5-1"``）在归一化后**原样返回**——它自然匹配不上任何合法题号（合法题号是
    ``integrity.is_valid_question_number`` 的 ``^[1-9]\\d*$``），不需要匹配层去猜它想表达什么。
    纯数字串去前导零；``"0"``/``"00"`` 去零后为空，退回 ``"0"`` 而不是空串——空串在调用方那里
    有「没有题号」的专门含义，两者不能混。
    """
    text = str(raw).strip().translate(_FULLWIDTH_DIGITS)
    if not text:
        return ""
    if text.isascii() and text.isdigit():
        return text.lstrip("0") or "0"
    return text


def decide_answer_write(*, existing_answer: str, existing_status: QuestionStatus, overwrite: bool) -> bool:
    """规则 5：这条匹配该不该写进这道题。

    三分支，顺序即优先级：

    - 现有答案为空（含纯空白）→ **写**，无论 ``overwrite``（填空永远允许）。
    - 现有答案非空且 ``status == approved`` → **不写**，无论 ``overwrite``（规格「绝不覆盖已
      approved 题目的现有答案」——已审核的题不能被一次重跑静默改写）。
    - 其余（非空、非 approved）→ ``overwrite`` 为真才写（硬伤 #3：默认只填空）。
    """
    if not existing_answer.strip():
        return True
    # 用 ``==`` 而不是 ``is``：``QuestionStatus`` 是 ``StrEnum``，库里存的是小写值
    # （``enum_col`` 走 ``values_callable``），将来若有调用方把 DB 里读出的裸字符串直接递进来，
    # ``==`` 仍然认得出 approved，``is`` 则会漏判——而漏判的后果是静默改写已审核的题。
    if existing_status == QuestionStatus.APPROVED:
        return False
    return overwrite


def match_answers(
    *,
    questions: Sequence[TargetQuestion],
    extracted: Sequence[ExtractedAnswer],
) -> AnswerMatchResult:
    """规则 2/3/4/6 的合体：把抽取到的答案按「节 + 归一化题号」匹配到目标题目。

    匹配对全部题目一视同仁（规则 3，无 approved 门槛）；无法唯一确定目标（跨节同号、节内重复
    题号、节信息对不上、全卷多候选）一律进 ``unknown_numbers`` 交给教师人工绑定，绝不猜。
    """
    # 按节身份分组，保留输入顺序。用归一化后的 ``str(section_id)`` 作 key：即便调用方传进来的
    # 是字符串（见模块顶部裁定）也与 UUID 一视同仁；两个仅大小写/空白不同的 id 会被并成一节，
    # 那种情况下同号题会走「节内重复 → unknown」的安全分支。
    by_section: dict[str, list[TargetQuestion]] = {}
    for question in questions:
        by_section.setdefault(_section_key(str(question.section_id)), []).append(question)

    matches: list[AnswerMatch] = []
    unknown_numbers: list[str] = []
    seen_unknown: set[str] = set()

    for item in extracted:
        number = normalize_answer_number(item.number)
        if not number:
            # 归一化后为空 → 根本不是题号，不构成「抽到却没匹配上」（谁也没法把空串绑到某题）。
            continue
        target = _resolve_target(item.section, number, by_section)
        if target is None:
            raw_number = item.number.strip()
            if raw_number not in seen_unknown:
                seen_unknown.add(raw_number)
                unknown_numbers.append(raw_number)
            continue
        matches.append(AnswerMatch(
            section_id=target.section_id,
            number=target.number,
            question_id=target.question_id,
            confidence=_clamp_confidence(item.confidence),
            answer_text=item.answer,
            analysis_text=item.analysis,
        ))

    matched_question_ids = {match.question_id for match in matches}

    low_confidence_numbers: list[str] = []
    seen_low: set[str] = set()
    for match in matches:
        if match.confidence < LOW_CONFIDENCE_THRESHOLD and match.number not in seen_low:
            seen_low.add(match.number)
            low_confidence_numbers.append(match.number)

    missing_numbers: list[str] = []
    seen_missing: set[str] = set()
    for question in questions:
        if question.question_id in matched_question_ids or question.answer.strip():
            continue
        if question.number not in seen_missing:
            seen_missing.add(question.number)
            missing_numbers.append(question.number)

    return AnswerMatchResult(
        matches=tuple(matches),
        low_confidence_numbers=tuple(low_confidence_numbers),
        unknown_numbers=tuple(unknown_numbers),
        missing_numbers=tuple(missing_numbers),
    )


def _section_key(raw: str) -> str:
    """节身份归一化：去首尾空白 + 全角数字转半角 + casefold（大小写不敏感）。

    只做比较用途，不改变 ``AnswerMatch.section_id`` 回传的原始值。
    """
    return raw.strip().translate(_FULLWIDTH_DIGITS).casefold()


def _resolve_target(
    section: str | None,
    number: str,
    by_section: dict[str, list[TargetQuestion]],
) -> TargetQuestion | None:
    """按归一化题号找唯一目标；候选数不是恰好 1 时返回 ``None``（绝不猜）。

    ``section`` 有实际内容 → 只在该节内找（规则 2 第一分支）；对不上任何节 → 候选为空 →
    ``None``（不退回全卷猜）。``section`` 为 ``None`` 或纯空白 → 全卷找（规则 2 第二分支）。
    """
    key = _section_key(section) if section is not None else ""
    if key:
        candidates = [q for q in by_section.get(key, ()) if normalize_answer_number(q.number) == number]
    else:
        candidates = [
            question
            for section_questions in by_section.values()
            for question in section_questions
            if normalize_answer_number(question.number) == number
        ]
    return candidates[0] if len(candidates) == 1 else None


def _clamp_confidence(value: object) -> float:
    """规则 6：把模型的 ``confidence`` 夹到 ``[0, 1]``；``NaN``/``None``/非数字一律 ``0.0``。

    旧实现 ``Math.max(0, Math.min(1, Number(value ?? 0)))`` 对 ``NaN`` 会原样渗出 ``NaN``
    （``Math.min``/``Math.max`` 遇 ``NaN`` 不成立），所以这里必须**先挡 NaN 再夹**，不能照抄
    那个表达式。字符串按 ``float()`` 解析（``"0.5"`` → 0.5、``"abc"`` → 0.0）；``bool`` 是
    ``int`` 的子类，``True`` → 1.0（与 ``Number(true) === 1`` 一致）；``None`` 与其它类型 → 0.0。
    """
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return 0.0
    elif isinstance(value, (int, float)):
        number = float(value)
    else:
        return 0.0
    if math.isnan(number):
        return 0.0
    return max(0.0, min(1.0, number))
