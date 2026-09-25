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

from collections.abc import Mapping
from typing import Any

from jianti_domains.enums import (
    AnswerSource,
    AssetKind,
    AssetRole,
    ContentKind,
    ExtractionVariantSource,
    QuestionType,
)
from jianti_domains.ingestion.schema import (
    ParsedImage,
    ParsedOption,
    ParsedQuestion,
    ParsedSection,
    ParseResult,
)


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
    }


def deserialize_parsed_option(raw: Mapping[str, Any]) -> ParsedOption:
    return ParsedOption(
        key=str(raw["key"]), content=str(raw.get("content", "")), image_ref=raw.get("imageRef")
    )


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
        role_hint=AssetRole(role_hint_raw) if role_hint_raw is not None else None,
        option_key=raw.get("optionKey"),
        kind=AssetKind(kind_raw) if kind_raw is not None else None,
        label=raw.get("label"),
    )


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
    )
