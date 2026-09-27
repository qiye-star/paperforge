"""``ParsedQuestion``/``ParseResult`` 的 JSON 线上格式——序列化（service.py 构造
``QuestionDraft.vision_variant_payload``/``text_variant_payload`` 时用）与反序列化
（adapters 层 ``SqlExtractionRepository.load_context()`` 读 ``documents.
text_parse_result`` 时用）两个方向共用同一套字段定义，避免两处各写一份、字段名
悄悄漂移。

放在 `jianti_domains`（领域层）而不是 `jianti_adapters`——这里只做 dict/dataclass
互转，不碰 sqlalchemy/httpx，不违反 domain-purity 契约；服务层需要序列化能力构造
落库草稿，把这套逻辑放去 adapters 会导致 `jianti_domains.ingestion.service` 反过来
依赖 `jianti_adapters`，方向倒转。

camelCase 对齐仓库出入参约定（backend/CLAUDE.md「出入参：camelCase」）——这个 JSON
形状目前只有 `question_extraction_variants.payload`/`documents.text_parse_result`
两个落脚点与教师前端未来的上传代码三方共用，不经过 FastAPI 的
``alias_generator=to_camel`` 自动转换，因此这里手写 camelCase key 名。
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Any

from jianti_domains.enums import (
    AnswerSource,
    AssetKind,
    AssetRole,
    ContentKind,
    ExtractionVariantSource,
    LooseImageReason,
    MaterialOrigin,
    QuestionType,
)
from jianti_domains.ingestion.schema import (
    DiagnosticKind,
    LooseImageNeighbor,
    ParseDiagnostic,
    ParsedImage,
    ParsedLooseImage,
    ParsedMaterial,
    ParsedOption,
    ParsedQuestion,
    ParsedSection,
    ParsedSpan,
    ParseResult,
    SpanPart,
)

#: bbox 的四个键——与 ``question_regions.bbox`` / 前端 ``BBox`` 同一形状。
_BBOX_KEYS = ("x", "y", "width", "height")


def serialize_parsed_option(option: ParsedOption) -> dict[str, Any]:
    payload: dict[str, Any] = {"key": option.key, "content": option.content}
    if option.image_ref is not None:
        payload["imageRef"] = option.image_ref
    return payload


def serialize_parsed_image(image: ParsedImage) -> dict[str, Any]:
    return {
        "imageId": image.image_id,
        "pageNumber": image.page_number,
        "x": image.x,
        "y": image.y,
        "width": image.width,
        "height": image.height,
        "nativeWidth": image.native_width,
        "nativeHeight": image.native_height,
        "roleHint": image.role_hint.value if image.role_hint is not None else None,
        "optionKey": image.option_key,
        "kind": image.kind.value if image.kind is not None else None,
        "label": image.label,
    }


def serialize_parsed_span(span: ParsedSpan) -> dict[str, Any]:
    return {"pageNumber": span.page_number, "part": span.part.value, "bbox": dict(span.bbox)}


def serialize_parsed_question(question: ParsedQuestion) -> dict[str, Any]:
    """``question_extraction_variants.payload``——「该路解析出的完整题目结构」
    （docs/rebuild/04 §2.3）的具体形状。两条路径（text/vision）都调用这一个函数，
    保证审核页两栏并排展示时字段名完全对齐。
    """
    return {
        "sectionLabel": question.section_label,
        "number": question.number,
        "type": question.type.value,
        "stem": question.stem,
        "options": [serialize_parsed_option(o) for o in question.options],
        "answer": question.answer,
        "analysis": question.analysis,
        "score": question.score,
        "pageNumber": question.page_number,
        "sourcePages": list(question.source_pages),
        "images": [serialize_parsed_image(i) for i in question.images],
        "tags": list(question.tags),
        "confidence": question.confidence,
        "answerSource": question.answer_source.value if question.answer_source is not None else None,
        "spans": [serialize_parsed_span(span) for span in question.spans],
    }


def deserialize_parsed_option(raw: Mapping[str, Any]) -> ParsedOption:
    return ParsedOption(
        key=str(raw["key"]), content=str(raw.get("content", "")), image_ref=raw.get("imageRef")
    )


def _role_hint(raw: object) -> AssetRole | None:
    """``roleHint``：10e 起路径 A 给答案区里的图标 ``"answer"``（→ ``AssetRole.ANSWER``，落库为答案图）。

    未知取值当作没给（``None`` = 题图），不让一个坏字段拖垮整份文档的反序列化——``text_parse_result``
    是前端上送的自由 JSON。"""
    if not isinstance(raw, str):
        return None
    try:
        return AssetRole(raw)
    except ValueError:
        return None


def deserialize_parsed_image(raw: Mapping[str, Any]) -> ParsedImage:
    role_hint_raw = raw.get("roleHint")
    kind_raw = raw.get("kind")
    return ParsedImage(
        image_id=str(raw["imageId"]),
        page_number=int(raw["pageNumber"]),
        x=float(raw["x"]),
        y=float(raw["y"]),
        width=float(raw["width"]),
        height=float(raw["height"]),
        native_width=raw.get("nativeWidth"),
        native_height=raw.get("nativeHeight"),
        role_hint=_role_hint(role_hint_raw),
        option_key=raw.get("optionKey"),
        kind=AssetKind(kind_raw) if kind_raw is not None else None,
        label=raw.get("label"),
    )


def _finite_number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def deserialize_parsed_span(raw: object) -> ParsedSpan | None:
    """容错解析：位置数据只用于画框与漏题提示，一条坏数据不能让整份文档的识题失败——
    形状不对（缺键、非有限数、宽高 ≤ 0、未知 part）直接返回 ``None``，由调用方丢弃。"""
    if not isinstance(raw, Mapping):
        return None
    page_number = raw.get("pageNumber")
    box = raw.get("bbox")
    if isinstance(page_number, bool) or not isinstance(page_number, int) or page_number < 1:
        return None
    if not isinstance(box, Mapping):
        return None
    values = {key: _finite_number(box.get(key)) for key in _BBOX_KEYS}
    if any(value is None for value in values.values()):
        return None
    bbox = {key: float(value) for key, value in values.items() if value is not None}
    if bbox["width"] <= 0 or bbox["height"] <= 0:
        return None
    try:
        part = SpanPart(raw.get("part", SpanPart.QUESTION.value))
    except ValueError:
        return None
    return ParsedSpan(page_number=page_number, part=part, bbox=bbox)


def _deserialize_spans(raw: object) -> tuple[ParsedSpan, ...]:
    if not isinstance(raw, list):
        return ()
    return tuple(span for span in (deserialize_parsed_span(item) for item in raw) if span is not None)


def deserialize_parse_diagnostic(raw: object) -> ParseDiagnostic | None:
    """同 ``deserialize_parsed_span`` 的容错口径：未知 kind、缺页码的条目丢弃。"""
    if not isinstance(raw, Mapping):
        return None
    kind_raw = raw.get("kind")
    if not isinstance(kind_raw, str):
        return None
    try:
        kind = DiagnosticKind(kind_raw)
    except ValueError:
        return None
    page_number = raw.get("pageNumber")
    if isinstance(page_number, bool) or not isinstance(page_number, int) or page_number < 1:
        return None
    number = raw.get("number")
    return ParseDiagnostic(
        kind=kind,
        section_label=str(raw.get("sectionLabel", "")),
        number=str(number) if number is not None else None,
        page_number=page_number,
        y=_finite_number(raw.get("y")) or 0.0,
        text=str(raw.get("text", ""))[:80],
    )


def deserialize_parsed_material(raw: object) -> ParsedMaterial | None:
    """容错口径同 ``deserialize_parsed_span``：缺 key/节名/页码、没有成员、未知 origin 的条目丢弃。"""
    if not isinstance(raw, Mapping):
        return None
    key, label = raw.get("materialKey"), raw.get("sectionLabel")
    page_number = raw.get("pageNumber")
    members = raw.get("memberNumbers")
    if not isinstance(key, str) or not key or not isinstance(label, str):
        return None
    if isinstance(page_number, bool) or not isinstance(page_number, int) or page_number < 1:
        return None
    if not isinstance(members, list):
        return None
    member_numbers = tuple(dict.fromkeys(str(number) for number in members if isinstance(number, str | int)))
    if not member_numbers:
        return None
    origin_raw = raw.get("origin")
    if not isinstance(origin_raw, str):
        return None
    try:
        origin = MaterialOrigin(origin_raw)
    except ValueError:
        return None
    return ParsedMaterial(
        material_key=key,
        section_label=label,
        content=str(raw.get("content", "")),
        page_number=page_number,
        spans=_deserialize_spans(raw.get("spans")),
        member_numbers=member_numbers,
        origin=origin,
    )


def _positive_int(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        return None
    return value


def _deserialize_neighbor(raw: object) -> LooseImageNeighbor | None:
    """``before``/``after``：``{sectionLabel, number}``——形状不对当作没有这一侧的邻题
    （卷首/卷末同样是 null）。"""
    if not isinstance(raw, Mapping):
        return None
    label, number = raw.get("sectionLabel"), raw.get("number")
    if not isinstance(label, str) or isinstance(number, bool) or not isinstance(number, str | int):
        return None
    number_text = str(number).strip()
    if not number_text:
        return None
    return LooseImageNeighbor(section_label=label, number=number_text)


def deserialize_parsed_loose_image(raw: object) -> ParsedLooseImage | None:
    """``textParseResult.looseImages[*]`` → ``ParsedLooseImage``（docs/rebuild/10e §1.3）。

    容错口径同 ``deserialize_parsed_span``：缺 ``imageId``/页码、bbox 不合法、``reason`` 不认识的条目
    整条丢弃（``reason`` 是 NOT NULL + CHECK 列，编一个值出来只会让教师看到错误的原因）；``before``/
    ``after``/``suggested``/``nativeWidth``/``nativeHeight`` 形状不对只丢那一个字段。
    """
    if not isinstance(raw, Mapping):
        return None
    image_id = raw.get("imageId")
    page_number = _positive_int(raw.get("pageNumber"))
    if not isinstance(image_id, str) or not image_id or page_number is None:
        return None
    box = raw.get("bbox")
    if not isinstance(box, Mapping):
        return None
    values = {key: _finite_number(box.get(key)) for key in _BBOX_KEYS}
    bbox = {key: value for key, value in values.items() if value is not None}
    if len(bbox) != len(_BBOX_KEYS) or bbox["width"] <= 0 or bbox["height"] <= 0:
        return None
    reason_raw = raw.get("reason")
    if not isinstance(reason_raw, str):
        return None
    try:
        reason = LooseImageReason(reason_raw)
    except ValueError:
        return None
    return ParsedLooseImage(
        image_id=image_id,
        page_number=page_number,
        bbox=bbox,
        native_width=_positive_int(raw.get("nativeWidth")),
        native_height=_positive_int(raw.get("nativeHeight")),
        before=_deserialize_neighbor(raw.get("before")),
        after=_deserialize_neighbor(raw.get("after")),
        suggested_after=raw.get("suggested") == "after",
        reason=reason,
    )


def _deserialize_loose_images(raw: object) -> tuple[ParsedLooseImage, ...]:
    """同一 ``(pageNumber, imageId)`` 只取第一条——``document_images`` 在这两列（加文档）上唯一。"""
    if not isinstance(raw, list):
        return ()
    by_key: dict[tuple[int, str], ParsedLooseImage] = {}
    for item in raw:
        image = deserialize_parsed_loose_image(item)
        if image is not None:
            by_key.setdefault((image.page_number, image.image_id), image)
    return tuple(by_key.values())


def deserialize_parsed_question(raw: Mapping[str, Any]) -> ParsedQuestion:
    answer_source_raw = raw.get("answerSource")
    return ParsedQuestion(
        section_label=str(raw["sectionLabel"]),
        number=str(raw["number"]),
        type=QuestionType(raw["type"]),
        stem=str(raw.get("stem", "")),
        options=tuple(deserialize_parsed_option(o) for o in raw.get("options", [])),
        answer=str(raw.get("answer", "")),
        analysis=str(raw.get("analysis", "")),
        score=raw.get("score"),
        page_number=int(raw["pageNumber"]),
        source_pages=tuple(int(p) for p in raw.get("sourcePages", [])),
        images=tuple(deserialize_parsed_image(i) for i in raw.get("images", [])),
        tags=tuple(str(t) for t in raw.get("tags", [])),
        confidence=float(raw.get("confidence", 0.0)),
        answer_source=AnswerSource(answer_source_raw) if answer_source_raw is not None else None,
        spans=_deserialize_spans(raw.get("spans")),
    )


def deserialize_parsed_section(raw: Mapping[str, Any]) -> ParsedSection:
    return ParsedSection(
        ordinal=int(raw["ordinal"]),
        label=str(raw["label"]),
        subject=raw.get("subject"),
        is_question_section=bool(raw.get("isQuestionSection", True)),
        page_from=raw.get("pageFrom"),
        page_to=raw.get("pageTo"),
    )


def deserialize_parse_result(raw: Mapping[str, Any] | None) -> ParseResult | None:
    """``documents.text_parse_result`` → ``ParseResult``——``None`` 原样透传（这份文档
    没有路径 A 结果，管道据此恒走 ``vision_single``，见 ``ExtractionContext.
    text_parse_result`` 的说明）。
    """
    if raw is None:
        return None
    content_kind_raw = raw.get("contentKind")
    return ParseResult(
        source=ExtractionVariantSource(raw.get("source", ExtractionVariantSource.TEXT.value)),
        content_kind=ContentKind(content_kind_raw) if content_kind_raw is not None else None,
        sections=tuple(deserialize_parsed_section(s) for s in raw.get("sections", [])),
        questions=tuple(deserialize_parsed_question(q) for q in raw.get("questions", [])),
        diagnostics=tuple(
            diagnostic
            for diagnostic in (deserialize_parse_diagnostic(item) for item in raw.get("diagnostics") or [])
            if diagnostic is not None
        ),
        materials=tuple(
            material
            for material in (deserialize_parsed_material(item) for item in raw.get("materials") or [])
            if material is not None
        ),
        loose_images=_deserialize_loose_images(raw.get("looseImages")),
    )
