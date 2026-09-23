"""流式解析器：从模型的 meta/question/done 事件流里逐个抽出顶层 JSON 对象。

从 `lib/streaming-extraction.ts`（88 行）移植的手写平衡括号扫描器：逐字符跟踪 `{`/`}`
深度，识别字符串内的引号与转义，使一个出现在 JSON 字符串值里的 `{` 不会影响深度计数。
这样无论模型输出的是 NDJSON 还是带缩进的美化输出，都能正确切出一个个顶层事件对象。

## 只有 buffer 是实例状态

`start`/`depth`/`quoted`/`escaped` 每次 `push()`/`finish()` 调用都从头重算——半截对象
会在下一次调用时被重新扫描一遍（O(n^2)，但与旧实现同构、正确）。不要把它"优化"成增量
状态机，那是另一个更容易出错的算法。

## v5 事件协议：比旧实现多一条 sections 校验

旧实现只校验 meta/question/done 三种事件的基本形状。这个系统把题目分节
（`ParsedSection`，见 `jianti_domains.ingestion.schema`），所以 meta 事件除了
`questionCount >= 1` 外，还必须携带至少一个 `sections` 元素——校验失败一律抛
`ExtractionProtocolError`（继承 `ModelError`，worker 的重试驱动靠
`isinstance(exc, ModelError)` 判定可重试性，见该类型的 docstring）。

排序、重复题号、题目总数是否与 `questionCount` 一致——这些校验都不在这里，那是
`jianti_domains.ingestion.service`（组装 `ParseResult` 时）的职责：这个解析器对
"题目"的内容一无所知，`question` 事件的 `question` 字段原样以 dict 形式传出，
留给下游按需归一化成 `ParsedQuestion`。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Final

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.ingestion.schema import ParsedSection

#: 未被转义、且后面不跟合法 JSON 转义字符的孤立反斜杠——模型输出 LaTeX 时的常客。
#: docs/rebuild/08 §3.3 的正则在 Markdown 里被吃掉了反斜杠，照抄会是语法错误，这里是
#: 修正后的版本。
_LONE_BACKSLASH: Final = re.compile(r'(?<!\\)\\(?!["\\/bfnrtu])')
_CODE_FENCE: Final = re.compile(r"```(?:json)?", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class MetaRecord:
    """`meta` 事件——每次解析必须最先出现、且只出现一次的事件，声明题目总数与分节。

    `sections` 已经是 `ParsedSection` 值对象（不是原始 dict）；`document_meta` 保留
    原样 dict，v5 协议里这部分字段的归一化不在这个解析器的职责范围内。
    """

    question_count: int
    sections: tuple[ParsedSection, ...]
    document_meta: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class QuestionRecord:
    """`question` 事件。`question` 原样保留为 dict——解析器不认识题目的内部结构，

    排序/题号合法性/与 questionCount 是否一致，都是 `service.py` 的事。
    """

    question: dict[str, Any]


@dataclass(frozen=True, slots=True)
class DoneRecord:
    """`done` 事件，无载荷。"""


#: `ExtractionStreamParser.push()`/`.finish()` 产出的事件联合类型。
StreamRecord = MetaRecord | QuestionRecord | DoneRecord


def _object_value(value: object) -> dict[str, Any] | None:
    return value if isinstance(value, dict) else None


def _optional_int(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _build_section(raw: object) -> ParsedSection:
    """把 meta 事件 `sections` 数组里的一个原始元素，落成一个 `ParsedSection`。

    模型按 `docs/rebuild/08` 提示词（`jianti_domains.ingestion.prompts`）以 camelCase
    输出 `isQuestionSection`/`pageFrom`/`pageTo`——与 `ParsedSection` 的 snake_case 字段
    名不同，在这个解析边界上做一次转换。
    """
    section = _object_value(raw)
    if section is None:
        raise ExtractionProtocolError("模型 meta 事件的 sections 元素不是 JSON 对象")
    ordinal = _optional_int(section.get("ordinal"))
    label = section.get("label")
    if ordinal is None:
        raise ExtractionProtocolError("模型 meta 事件的 sections 元素缺少有效 ordinal")
    if not isinstance(label, str) or not label:
        raise ExtractionProtocolError("模型 meta 事件的 sections 元素缺少有效 label")
    subject = section.get("subject")
    return ParsedSection(
        ordinal=ordinal,
        label=label,
        subject=subject if isinstance(subject, str) else None,
        is_question_section=bool(section.get("isQuestionSection", True)),
        page_from=_optional_int(section.get("pageFrom")),
        page_to=_optional_int(section.get("pageTo")),
    )


def _validate_meta(record: dict[str, Any]) -> MetaRecord:
    question_count = _optional_int(record.get("questionCount"))
    if question_count is None or question_count < 1:
        raise ExtractionProtocolError("模型 meta 事件缺少有效 questionCount")
    sections_raw = record.get("sections")
    if not isinstance(sections_raw, list) or not sections_raw:
        raise ExtractionProtocolError("模型 meta 事件缺少 sections")
    sections = tuple(_build_section(item) for item in sections_raw)
    document_meta = _object_value(record.get("documentMeta"))
    return MetaRecord(
        question_count=question_count,
        sections=sections,
        document_meta=document_meta if document_meta is not None else {},
    )


def _validate_question(record: dict[str, Any]) -> QuestionRecord:
    question = _object_value(record.get("question"))
    if not question:
        raise ExtractionProtocolError("模型 question 事件缺少 question 对象")
    return QuestionRecord(question=question)


def _validate_record(value: object) -> StreamRecord:
    record = _object_value(value)
    if record is None:
        raise ExtractionProtocolError("模型流事件不是 JSON 对象")
    event = record.get("event")
    if event == "meta":
        return _validate_meta(record)
    if event == "question":
        return _validate_question(record)
    if event == "done":
        return DoneRecord()
    raise ExtractionProtocolError(f"未知模型流事件：{event if event is not None else '空值'}")


def _parse_and_validate(raw: str) -> StreamRecord:
    """`json.loads(raw)` 失败时只重试一次：用 `_LONE_BACKSLASH` 修一次再试。

    不要无条件预处理——会破坏本来合法的转义（`\\n`/`\\t`/`\\uXXXX` 等）。两次都失败
    是真错误，抛 `ExtractionProtocolError`，不再尝试第三次。
    """
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        repaired = _LONE_BACKSLASH.sub(r"\\\\", raw)
        try:
            value = json.loads(repaired)
        except json.JSONDecodeError as exc:
            raise ExtractionProtocolError("模型流事件不是合法 JSON") from exc
    return _validate_record(value)


class ExtractionStreamParser:
    """手写平衡括号扫描器：从文本流里逐个抽出顶层 JSON 对象，跳过字符串内的花括号。

    只有 `_buffer` 是实例状态；`push()`/`finish()` 都会重新扫描整个 buffer——模块
    docstring 顶部有详细说明，不要改成增量状态机。
    """

    def __init__(self) -> None:
        self._buffer = ""

    def push(self, delta: str) -> list[StreamRecord]:
        self._buffer += delta
        return self._drain(final=False)

    def finish(self) -> list[StreamRecord]:
        records = self._drain(final=True)
        rest = _CODE_FENCE.sub("", self._buffer).strip()
        if rest:
            raise ExtractionProtocolError("模型流末尾存在未完成的 JSON 事件")
        self._buffer = ""
        return records

    def _drain(self, *, final: bool) -> list[StreamRecord]:
        records: list[StreamRecord] = []
        buffer = self._buffer
        start = -1
        depth = 0
        quoted = False
        escaped = False
        consumed = 0
        for index, character in enumerate(buffer):
            if start < 0:
                if character == "{":
                    start = index
                    depth = 1
                continue
            if quoted:
                if escaped:
                    escaped = False
                elif character == "\\":
                    escaped = True
                elif character == '"':
                    quoted = False
                continue
            if character == '"':
                quoted = True
            elif character == "{":
                depth += 1
            elif character == "}":
                depth -= 1
                if depth == 0:
                    raw = buffer[start : index + 1]
                    records.append(_parse_and_validate(raw))
                    consumed = index + 1
                    start = -1
        if consumed:
            self._buffer = buffer[consumed:]
        if final and start >= 0:
            raise ExtractionProtocolError("模型流在 JSON 事件中途结束")
        return records
