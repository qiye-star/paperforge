"""答案卷补充导入的纯匹配规则（无端点、无 IO）。

规格：``docs/rebuild/10-教师端-导入与审核.md`` §2.6 与其「五个硬伤」表；
旧实现（只读参考）：``app/api/documents/[documentId]/answers/route.ts``。这里逐条修掉该实现
在匹配与写入上的技术债——它拿一个普通 JSON body、用 ``String(number).trim()`` 做精确相等、
且「必须先有 approved 题目否则 409」。

## 五条与本模块相关的规则（每条都对应一个硬伤或一条验收）

1. **题号归一化**（硬伤 #2 的一半）：去首尾空白、全角数字转半角、去前导零。非法题号（如
   ``"5-1"``）**原样返回**——匹配层不试图「修好」它，非法性属于 ``integrity.py`` 的职责。
2. **按节匹配、不串号**（硬伤 #2 的另一半）：抽取项带的节名先按调用方给的 ``section_keys``
   解析成唯一一节，解析到就只在该节内找；解析不出来（没带节名 / 没给 keys / 命中多节 / 对不上）
   就退回**全卷唯一候选**规则，多个候选绝不猜——这正是硬伤 #5 要求界面上能人工绑定的场景。
3. **不分 status**（硬伤 #1）：匹配对全部题目一视同仁，去掉旧实现「仅 approved」的硬门槛。
4. **四类分区**（验收 52）：``matches`` / ``low_confidence_numbers`` / ``unknown_numbers`` /
   ``missing_numbers``，顺序按输入稳定，便于断言与前端逐批累计。答案与解析**都为空**的抽取项
   （旧实现 ``answer || analysis ? [...] : []``）整条丢弃，四个分区里都不出现。``missing_numbers``
   的口径是**仍缺答案**：目标题现有答案为空，且**没有任何命中提供非空答案文本**——只带回解析
   （``answer=""``）的命中不是一条可写入的答案，不能把该题从缺答案名单里划掉。
5. **写不写**（硬伤 #3 + 规格「绝不覆盖已 approved 题目的现有答案」）：见
   ``decide_answer_write``——默认只填空，且已审核题目的现有答案永不被静默改写。
6. **置信度**：clamp 到 ``[0, 1]``；``NaN`` / 非数字 / ``None`` 一律按 ``0.0``——旧实现
   ``Math.max(0, Math.min(1, Number(x ?? 0)))`` 对 ``NaN`` 会**原样返回 NaN**（min/max 遇 NaN
   不成立），这条是修掉那半个 bug 之后的语义。

答案卷 PDF 落盘（硬伤 #4）与三个端点、import 行生命周期是 T5B 的事——这个模块刻意不碰
SQLAlchemy、httpx 或任何框架对象，好让 ``tests/unit/`` 断网可跑。

## 节身份怎么解析：``section_keys``（调用方给的每节识别字符串）

冻结接口的 ``TargetQuestion`` 只带 ``section_id: UUID``，模型给的却是 ``section`` 文字标签，
两者本来不可比（旧实现拿 ``normalize(section) == str(section_id)`` 比，生产里永远比不中）。
因此 ``match_answers`` 新增关键字参数 ``section_keys: Mapping[UUID, Sequence[str]]``：调用方
（T5B）为每个 section id 提供它在库里的识别字符串（``document_sections.label`` / ``subject``）。
解析规则：两侧都过 ``normalize_section_key`` 后**相等**，或某一节的 key 与它**互相包含**，
且这样的节**恰好只有一节**才算解析成功；命中多节一律算未解析，退回全卷唯一候选规则。
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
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

#: 节名两侧常见的包裹括号——答案卷排版里 ``【英语】`` 与 ``英语`` 是同一节。
_BRACKET_CHARS: Final = "【】[]()（）"


def normalize_section_key(raw: str) -> str:
    """节名/节 key 的归一化：去首尾空白 → 全角转半角 → casefold → 剥掉两侧包裹括号。

    只做「同一节名的常见写法」这一层：空白、全角、大小写、包裹括号。**刻意不做**更激进的模糊
    匹配（编辑距离、去前缀、子串之外的推断）——那会凭空把两节并成一节，而匹配层宁可解析不出、
    退回全卷唯一候选，也不猜。
    """
    text = _to_halfwidth(str(raw)).strip().casefold()
    return text.strip(_BRACKET_CHARS).strip()


def _to_halfwidth(text: str) -> str:
    """可打印全角字符（U+FF01–U+FF5E）与全角空格（U+3000）→ 对应半角。

    用显式映射而不是 ``unicodedata.normalize("NFKC", ...)``：NFKC 还会做兼容折叠（``"①"``
    → ``"1"``、``"½"`` → ``"1⁄2"``），那是「全角转半角」之外的授权；这里只搬全角码位。
    """
    chars: list[str] = []
    for char in text:
        code = ord(char)
        if code == 0x3000:
            chars.append(" ")
        elif 0xFF01 <= code <= 0xFF5E:
            chars.append(chr(code - 0xFEE0))
        else:
            chars.append(char)
    return "".join(chars)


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
    的题号；``unknown_numbers`` 是抽到却没匹配上的题号；``missing_numbers`` 是目标卷里**仍缺
    答案**的题号——现有答案为空且没有任何命中提供非空答案文本。全部按输入顺序输出。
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
    section_keys: Mapping[UUID, Sequence[str]] | None = None,
) -> AnswerMatchResult:
    """规则 2/3/4/6 的合体：把抽取到的答案按「节 + 归一化题号」匹配到目标题目。

    ``section_keys`` 由调用方（T5B）给出：每个 section id → 它在库里的识别字符串（``label`` /
    ``subject``）。不传时任何 ``ExtractedAnswer.section`` 都解析不出节，一律走全卷唯一候选规则
    ——那是给不关心节信息的调用方的退化用法，不是生产路径。

    匹配对全部题目一视同仁（规则 3，无 approved 门槛）；无法唯一确定目标（跨节同号、节内重复
    题号、全卷多候选）一律进 ``unknown_numbers`` 交给教师人工绑定，绝不猜。答案与解析都为空的
    抽取项**直接丢弃**（旧实现 ``answer || analysis ? [...] : []``）：它既不是一条可写入的答案，
    留在命中集里只会让 ``missing_numbers`` 误以为该题已答。
    """
    # 按节身份分组，保留输入顺序。
    by_section: dict[UUID, list[TargetQuestion]] = {}
    for question in questions:
        by_section.setdefault(question.section_id, []).append(question)

    normalized_keys = _normalized_section_keys(section_keys)

    matches: list[AnswerMatch] = []
    unknown_numbers: list[str] = []
    seen_unknown: set[str] = set()

    for item in extracted:
        if not item.answer.strip() and not item.analysis.strip():
            # 空答案 + 空解析：四个分区里都不出现（见 docstring）。
            continue
        number = normalize_answer_number(item.number)
        if not number:
            # 归一化后为空 → 根本不是题号，不构成「抽到却没匹配上」（谁也没法把空串绑到某题）。
            continue
        target = _resolve_target(item.section, number, by_section, normalized_keys)
        if target is None:
            raw_number = item.number.strip()
            if raw_number not in seen_unknown:
                seen_unknown.add(raw_number)
                # 坐标不对称（有意）：unknown 用抽取项的原样题号，教师要看模型到底说了什么
                # （例如 "5-1"）；low_confidence_numbers 则回显目标题目原题号，见下。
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

    # 「这道题有答案了」只算**带回非空答案文本**的命中：一条只带解析（answer=""）的命中不是
    # 一条可写入的答案，不能把该题从 missing_numbers 里划掉（规格 §2.6 的「仍缺答案」）。
    answered_question_ids = {
        match.question_id for match in matches if match.answer_text.strip()
    }

    # low_confidence_numbers 回显**目标题目**的原题号，与 matches[].number 同一坐标系（教师按卷面
    # 题号核对）；unknown_numbers 相反，保留抽取项原样字符串。这是有意的不对称：前者是「哪道题
    # 的答案不可信」，后者是「模型多说了个什么」。两者在抽取题号带前导零（"01" vs 目标 "1"）时
    # 不相等，别把它们当同一坐标去 join。
    low_confidence_numbers: list[str] = []
    seen_low: set[str] = set()
    for match in matches:
        if match.confidence < LOW_CONFIDENCE_THRESHOLD and match.number not in seen_low:
            seen_low.add(match.number)
            low_confidence_numbers.append(match.number)

    missing_numbers: list[str] = []
    seen_missing: set[str] = set()
    for question in questions:
        # 现有答案非空 → 题本就有答案；有命中提供非空答案文本 → 这次补上了。两者都不算「仍缺」。
        if question.question_id in answered_question_ids or question.answer.strip():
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


def _normalized_section_keys(
    section_keys: Mapping[UUID, Sequence[str]] | None,
) -> dict[UUID, frozenset[str]]:
    """把调用方给的每节识别字符串预先归一化；归一化后为空的 key 丢掉（空 key 会命中一切）。"""
    if not section_keys:
        return {}
    normalized: dict[UUID, frozenset[str]] = {}
    for section_id, raw_keys in section_keys.items():
        keys = {normalize_section_key(key) for key in raw_keys}
        keys.discard("")
        normalized[section_id] = frozenset(keys)
    return normalized


def _resolve_section(
    label_key: str,
    by_section: Mapping[UUID, Sequence[TargetQuestion]],
    keys_by_section: Mapping[UUID, frozenset[str]],
) -> UUID | None:
    """把（已归一化的）模型节名解析成唯一的 section id。

    某节算命中：它的任一 key 与 ``label_key`` **相等**，或两者**互相包含**。命中的节**恰好一节**
    才解析成功；命中多节（例如同一个 key 挂到两节）与命中零节同样返回 ``None``——绝不猜。
    只在 ``by_section`` 里实际有题的节里选，避免解析到一个卷面上并不存在的节。
    """
    if not label_key:
        return None
    matched = [
        section_id
        for section_id in by_section
        if any(label_key == key or label_key in key or key in label_key
               for key in keys_by_section.get(section_id, frozenset()))
    ]
    return matched[0] if len(matched) == 1 else None


def _resolve_target(
    section: str | None,
    number: str,
    by_section: Mapping[UUID, Sequence[TargetQuestion]],
    keys_by_section: Mapping[UUID, frozenset[str]],
) -> TargetQuestion | None:
    """按归一化题号找唯一目标；候选数不是恰好 1 时返回 ``None``（绝不猜）。

    ``section`` 解析到唯一一节 → 只在该节内找；该节内 0 或多候选都算失败，**不外溢**到全卷。
    解析不出（没带节名 / 没给 section_keys / 命中多节 / 对不上任何 key）→ 退回**全卷**唯一候选。
    """
    label_key = normalize_section_key(section) if section is not None else ""
    section_id = _resolve_section(label_key, by_section, keys_by_section)
    if section_id is not None:
        candidates = [
            question
            for question in by_section.get(section_id, ())
            if normalize_answer_number(question.number) == number
        ]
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
