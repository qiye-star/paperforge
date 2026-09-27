"""模型原始 JSON → ``ParsedQuestion``/``ParsedSection`` 的归一化。

从 ``lib/document-extraction.ts:60-161``（``safeExtractionBox``/``normalizeQuestionValue``）与
``lib/question-text.js``（``stripLeadingQuestionNumber``）逐项移植，覆盖 bbox 夹逼、题号-题干切分、
``page``/``page_number`` 解析优先级、``type``/``kind``/``role`` 白名单+默认值、``tags`` 去重+白名单+
截断、``confidence`` 夹逼这几条数值行为——旧实现每一条都有专门的正则/边界断言，移植时不能丢。

## 与旧实现的三处出入（本模块新增，旧代码没有对应逻辑）

1. **``option_key`` 同题内去重**：``question_assets`` 表有部分唯一索引
   ``(question_id, option_key) WHERE option_key IS NOT NULL``（见 ``docs/rebuild/04``）。模型偶尔会给
   同一题的两个 asset 都打上 ``optionKey:"A"``，如果原样落库会撞索引，导致整题连带良好的其余字段一起
   失败。这里只丢弃后出现的重复项（保留第一个），并把丢弃记录写进 ``discardedAssets`` 诊断——不是
   静默吞掉，也不像旧实现那样整题报错。
2. **``sectionLabel`` 找不到对应节时不丢题**：新系统把题号的"连续性"下放到节内（决策 18），一道题
   必须归属某个节。模型如果输出了一个 ``sections`` 里没声明过的 ``sectionLabel``（多数是模型没把这个
   节写进 meta 事件的 sections 数组，属于模型失误而不是题目本身有问题），这里追加一个新节兜底，而不是
   把整道本身合法的题目丢掉。
3. **没有 ``needsHumanReview``**：v5 提示词（``jianti_domains.ingestion.prompts``）已经把这个字段从协议
   里删掉了，``review.decide_review()`` 才是复核判定的唯一出处——这个模块不读、也不产出这个概念。

## ``normalize_question`` 的返回形状

签名上只声明产出一个 ``ParsedQuestion``，但同题内的 asset 去重是一个必须让调用方看见的诊断事件
（丢弃的是模型明确给出的图片位置信息，教师应该能在审核页看到"这张图因为选项键重复被丢弃"）。所以
实际返回 ``tuple[ParsedQuestion, dict[str, Any]]``：第二个元素目前只有一个键 ``discardedAssets``，
每一项是被丢弃 asset 的诊断快照（``optionKey``/``role``/``kind``/``page``）。之所以不把这条信息塞进
``ParsedQuestion`` 本身——这个 dataclass（T4）是纯粹的解析结果值对象，形状被下游（DB upsert、review）
依赖，节外之物不应该借着"顺路"混进去。

## ``sections`` 参数是可变的，会被就地追加

``normalize_question`` 的 ``sections`` 形参类型是 ``list[ParsedSection]``（不是不可变的
``tuple[ParsedSection, ...]``）——上面第 2 条出入要求"找不到节就新建一个"，而新建的节要让同一份文档
后续题目、以及调用方最终写库时都看得见。调用方对一份文档里的全部原始题目顺序调用本函数时，应该复用
同一个 list 实例（通常以 ``list(normalize_sections(meta_raw_sections))`` 作为初始值）而不是每次新建，
否则每道题各自的"新建节"互相看不见彼此，会重复建出同名新节。
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping
from typing import Any, Final

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.enums import AssetKind, AssetRole, QuestionType
from jianti_domains.ingestion.integrity import is_valid_question_number
from jianti_domains.ingestion.schema import (
    ParsedImage,
    ParsedOption,
    ParsedQuestion,
    ParsedSection,
    ParsedSpan,
    SpanPart,
)

_TYPE_VALUES: frozenset[str] = frozenset(t.value for t in QuestionType)
_KIND_VALUES: frozenset[str] = frozenset(k.value for k in AssetKind)
_ROLE_VALUES: frozenset[str] = frozenset(r.value for r in AssetRole)

#: lib/question-text.js:5-8 逐字移植。顶层题号后面必须紧跟一个"点号/顿号类"分隔符才算数——
#: 单独的 "." 后面如果还跟着数字（"1.5 千克"）或者根本不是这四个字符之一（"1:2 的比例"），
#: 都不算题号标记，stem 原样保留。
_LEADING_NUMBER_TEMPLATE = r"^\s*{number}\s*(?:[.．](?!\d)|[、。])\s*"


def strip_leading_question_number(stem: str, number: str) -> str:
    """去掉 ``stem`` 开头重复的顶层题号标记（如果有）。

    ``number`` 必须先满足 ``is_valid_question_number``——不合法时只做 ``lstrip()``，与
    lib/question-text.js 的 ``stripLeadingQuestionNumber`` 完全一致（该分支在
    ``normalize_question`` 的实际调用路径上是死代码，因为不合法题号已经在更早处被拒绝；单独
    导出这个函数是为了它能独立测试，且未来别的调用方直接复用时不必重新验证题号）。
    """
    if not is_valid_question_number(number):
        return stem.lstrip()
    pattern = re.compile(_LEADING_NUMBER_TEMPLATE.format(number=re.escape(number)))
    return pattern.sub("", stem, count=1).lstrip()


def safe_extraction_box(bbox: dict[str, Any]) -> tuple[float, float, float, float]:
    """``lib/document-extraction.ts:60-69`` 的 ``safeExtractionBox`` 逐项移植。

    返回 ``(x, y, width, height)``。调用方必须先用 ``_validated_box`` 确认 ``bbox`` 是一个
    带有效 x/y/width/height 的字典——这个函数本身仍然对缺失字段有默认值（x/y 默认 0，
    width/height 默认 10），与旧实现一样只在那一条真实调用路径上是死代码，保留是为了这个
    工具函数本身的行为与旧实现逐字段对应、可以独立测试。
    """
    x = max(0.0, min(99.9, _finite_number(bbox.get("x")) or 0.0))
    y = max(0.0, min(99.9, _finite_number(bbox.get("y")) or 0.0))
    width = max(0.1, min(100.0 - x, _finite_number(bbox.get("width")) or 10.0))
    height = max(0.1, min(100.0 - y, _finite_number(bbox.get("height")) or 10.0))
    return x, y, width, height


def _finite_number(value: object) -> float | None:
    """把模型输出里的数值字段解析成 ``float``；非数字（含字符串、``None``、``bool``）一律拒绝。

    与 ``integrity._js_number`` 的宽松字符串强转语义故意不同：那个函数服务于题号/页码这类
    "模型有时会把数字写成字符串"的字段；这里服务于 bbox 坐标——提示词（``SYSTEM_PROMPT``）
    明确要求 ``{"x":数字,...}`` 必须是 JSON 数字类型，模型认真遵守时这里永远是 int/float，
    宽松到接受字符串反而会掩盖"模型没有输出合法 JSON 数字"这个真实错误。
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        result = float(value)
        return result if math.isfinite(result) else None
    return None


def _bounded_int(value: object, *, minimum: int, maximum: int) -> int | None:
    """整数校验：必须是（或可无损转换为）整数，且落在 ``[minimum, maximum]`` 闭区间内。"""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        candidate = value
    elif isinstance(value, float) and value.is_integer():
        candidate = int(value)
    else:
        return None
    return candidate if minimum <= candidate <= maximum else None


def _validated_box(bbox: object) -> dict[str, Any] | None:
    """``hasExplicitBox``（``lib/document-extraction.ts:53-58``）移植：bbox 必须是恰好带

    x/y/width/height 四个有限数字字段的对象，且 width/height 严格为正——校验通过时原样返回
    ``bbox`` 本身（供调用方直接传给 ``safe_extraction_box``，不需要重新 ``isinstance`` 缩窄类型），
    否则返回 ``None``。数组形 bbox（如 ``[9,39,35,55]``）在 JS 里虽然 ``typeof`` 也是
    ``"object"``，但取不到 ``.x``，等价于这里直接判 ``isinstance(bbox, dict)`` 为 False——同一条
    判据，Python 里写法更直接。
    """
    if not isinstance(bbox, dict):
        return None
    x = _finite_number(bbox.get("x"))
    y = _finite_number(bbox.get("y"))
    width = _finite_number(bbox.get("width"))
    height = _finite_number(bbox.get("height"))
    if x is None or y is None or width is None or height is None or width <= 0 or height <= 0:
        return None
    return bbox


def _distinct_pages(value: object, page_count: int) -> tuple[int, ...]:
    """``distinctPages``（``lib/document-extraction.ts:79-83``）移植：非法/越界页码整体丢弃，

    保留的页码去重后升序排列。
    """
    if not isinstance(value, list):
        return ()
    pages: set[int] = set()
    for item in value:
        candidate = _bounded_int(item, minimum=1, maximum=page_count)
        if candidate is not None:
            pages.add(candidate)
    return tuple(sorted(pages))


def _normalize_tags(raw_tags: object, allowed_tags: frozenset[str]) -> tuple[str, ...]:
    """去重 + 白名单过滤 + 截断到 3 个——顺序与 ``lib/document-extraction.ts:139-141`` 的

    ``Array.from(new Set(item.tags.map(String).filter(...))).slice(0, 3)`` 效果等价：先过滤
    白名单再去重、还是先去重再过滤白名单，对"哪些标签存活"和"存活标签的相对顺序"没有区别
    （两步操作互不影响对方的判定依据），这里选择更省一次遍历的顺序。
    """
    if not isinstance(raw_tags, list):
        return ()
    seen: set[str] = set()
    result: list[str] = []
    for item in raw_tags:
        tag = str(item)
        if tag in allowed_tags and tag not in seen:
            seen.add(tag)
            result.append(tag)
            if len(result) == 3:
                break
    return tuple(result)


def _normalize_role(raw_role: object) -> AssetRole:
    # `raw_role in _ROLE_VALUES`（一个 frozenset[str]）为真时 raw_role 必然已经是 str——Python
    # 的 `in`/`==` 不在 str 与非 str 之间做隐式转换；显式 str(...) 只是把这条事实讲给 mypy 听。
    return AssetRole(str(raw_role)) if raw_role in _ROLE_VALUES else AssetRole.QUESTION


def _normalize_kind(raw_kind: object) -> AssetKind:
    return AssetKind(str(raw_kind)) if raw_kind in _KIND_VALUES else AssetKind.FIGURE


def _normalize_label(raw_label: object) -> str | None:
    """``label`` 原样透传，不像旧实现那样补一个"题图"/"答案图"默认值——``ParsedImage.label``

    的 NOT NULL 强制是 08b 落库前校验层的职责（见 ``schema.py`` 顶部说明），这一层只负责如实
    反映模型到底有没有给出这个字段。
    """
    return raw_label if isinstance(raw_label, str) and raw_label else None


def _normalize_options(raw_options: object) -> tuple[ParsedOption, ...]:
    if not isinstance(raw_options, list):
        return ()
    options: list[ParsedOption] = []
    for raw_option in raw_options:
        if not isinstance(raw_option, dict):
            continue
        key = raw_option.get("key")
        content = raw_option.get("content")
        options.append(ParsedOption(
            key=str(key) if key is not None else "",
            content=str(content) if content is not None else "",
        ))
    return tuple(options)


def _normalize_assets(
    raw_assets: object, *, page_count: int
) -> tuple[tuple[ParsedImage, ...], list[dict[str, Any]]]:
    """asset 逐项校验 + ``option_key`` 同题去重。返回 ``(images, discarded_assets)``。

    校验顺序：page 合法性 → bbox 合法性（``_validated_box``）→ ``option_key`` 去重。丢弃只
    因为 page/bbox 不合法的 asset 不计入 ``discarded_assets``——那类丢弃是"模型没给出可用的图片
    位置"，本来就不会落库，不是这里新增的行为，跟旧实现完全同构（旧实现里这类 asset 直接从
    ``flatMap`` 结果里消失，没有专门诊断）。``discarded_assets`` 只记录"本来位置信息合法、但因为
    ``option_key`` 撞了同题内唯一约束而被丢弃"的那些——这是本模块新增的行为，需要让调用方看见。
    """
    if not isinstance(raw_assets, list):
        return (), []
    images: list[ParsedImage] = []
    discarded: list[dict[str, Any]] = []
    seen_option_keys: set[str] = set()
    for index, raw_asset in enumerate(raw_assets):
        if not isinstance(raw_asset, dict):
            continue
        page = _bounded_int(raw_asset.get("page"), minimum=1, maximum=page_count)
        bbox = _validated_box(raw_asset.get("bbox"))
        if page is None or bbox is None:
            continue
        role = _normalize_role(raw_asset.get("role"))
        kind = _normalize_kind(raw_asset.get("kind"))
        label = _normalize_label(raw_asset.get("label"))
        option_key_raw = raw_asset.get("optionKey")
        option_key = str(option_key_raw) if isinstance(option_key_raw, str) and option_key_raw else None
        if option_key is not None and option_key in seen_option_keys:
            discarded.append({
                "optionKey": option_key,
                "role": role.value,
                "kind": kind.value,
                "page": page,
            })
            continue
        if option_key is not None:
            seen_option_keys.add(option_key)
        x, y, width, height = safe_extraction_box(bbox)
        images.append(ParsedImage(
            image_id=str(index),
            page_number=page,
            x=x,
            y=y,
            width=width,
            height=height,
            role_hint=role,
            option_key=option_key,
            kind=kind,
            label=label,
        ))
    return tuple(images), discarded


def _resolve_page_number(
    raw: dict[str, Any], *, page_count: int, source_pages: tuple[int, ...], images: tuple[ParsedImage, ...]
) -> int:
    """``page`` 解析优先级——``lib/document-extraction.ts:103-109`` 逐字段移植：

    1. ``firstLinePage``：必须是 ``1..page_count`` 的整数，且（``sourcePages`` 为空，或
       ``firstLinePage`` 属于 ``sourcePages``）；
    2. 否则 ``sourcePages[0]``；
    3. 否则首个 ``role=question`` asset 的 page；
    4. 否则 1。
    """
    first_line_page = _bounded_int(raw.get("firstLinePage"), minimum=1, maximum=page_count)
    if first_line_page is not None and (not source_pages or first_line_page in source_pages):
        return first_line_page
    if source_pages:
        return source_pages[0]
    for image in images:
        if image.role_hint is AssetRole.QUESTION:
            return image.page_number
    return 1


def _resolve_type(raw_type: object) -> QuestionType:
    return QuestionType(str(raw_type)) if raw_type in _TYPE_VALUES else QuestionType.ANSWER


def _resolve_confidence(raw_confidence: object) -> float:
    value = _finite_number(raw_confidence)
    return max(0.0, min(1.0, value if value is not None else 0.0))


def _resolve_section(section_label: str, sections: list[ParsedSection]) -> None:
    """``sectionLabel`` 在 ``sections`` 里找不到匹配项时，追加一个新节（就地修改 ``sections``）。

    新节的 ``ordinal`` 取现有最大 ``ordinal + 1``（``sections`` 为空时从 1 开始）；默认
    ``is_question_section=True``——模型既然给一道题标了这个 ``sectionLabel``，这道题本身是合法
    题目，新节没有理由被标成非题目节（那样这道题会在 ``numbering.py`` 里被整节跳过统计）。
    """
    if any(section.label == section_label for section in sections):
        return
    next_ordinal = max((section.ordinal for section in sections), default=0) + 1
    sections.append(ParsedSection(ordinal=next_ordinal, label=section_label, is_question_section=True))


def normalize_sections(raw: object) -> tuple[ParsedSection, ...]:
    """meta 事件 ``sections`` 数组（原始 dict 列表）→ ``tuple[ParsedSection, ...]``。

    校验规则与 ``stream_parser._build_section`` 一致（ordinal 必须是整数、label 必须是非空
    字符串），因为两者服务于同一份原始协议形状；这里单独导出成公共函数，供本模块调用方在拿到
    ``normalize_question`` 之前构造初始的可变 ``sections`` 列表用
    （``list(normalize_sections(raw_meta["sections"]))``），不需要依赖
    ``ExtractionStreamParser`` 内部私有的构造逻辑。
    """
    if not isinstance(raw, list):
        raise ExtractionProtocolError("模型 meta 事件的 sections 不是数组")
    sections: list[ParsedSection] = []
    for item in raw:
        if not isinstance(item, dict):
            raise ExtractionProtocolError("模型 meta 事件的 sections 元素不是 JSON 对象")
        ordinal = item.get("ordinal")
        if not isinstance(ordinal, int) or isinstance(ordinal, bool):
            raise ExtractionProtocolError("模型 meta 事件的 sections 元素缺少有效 ordinal")
        label = item.get("label")
        if not isinstance(label, str) or not label:
            raise ExtractionProtocolError("模型 meta 事件的 sections 元素缺少有效 label")
        subject = item.get("subject")
        page_from = item.get("pageFrom")
        page_to = item.get("pageTo")
        sections.append(ParsedSection(
            ordinal=ordinal,
            label=label,
            subject=subject if isinstance(subject, str) else None,
            is_question_section=bool(item.get("isQuestionSection", True)),
            page_from=page_from if isinstance(page_from, int) and not isinstance(page_from, bool) else None,
            page_to=page_to if isinstance(page_to, int) and not isinstance(page_to, bool) else None,
        ))
    return tuple(sections)


#: 10d §五（D5）：估算框的左右边距——模型只给纵向范围，横向一律取版心。
_HINT_X: Final = 4.0
_HINT_WIDTH: Final = 92.0
#: 纵向范围小于 1% 的提示当作噪音丢弃。
_HINT_MIN_HEIGHT: Final = 1.0


def _normalize_region_hints(raw: object, *, page_count: int) -> tuple[ParsedSpan, ...]:
    """视觉给的粗略纵向范围 → 题面段 spans（``part=question``），落库为 ``auto_vision`` 虚线框。

    严格校验、宁缺毋滥：页码越界、非有限数、``yStart >= yEnd``、越出 0~100、高度 < 1% 的条目
    一律丢弃；同一页只取第一条（``question_regions`` 在 (question_id, page_number) 上唯一）。
    """
    if not isinstance(raw, list):
        return ()
    spans: dict[int, ParsedSpan] = {}
    for item in raw:
        if not isinstance(item, Mapping):
            continue
        page = item.get("page")
        y_start, y_end = _finite_number(item.get("yStart")), _finite_number(item.get("yEnd"))
        if isinstance(page, bool) or not isinstance(page, int) or not 1 <= page <= page_count:
            continue
        if y_start is None or y_end is None or not 0 <= y_start < y_end <= 100:
            continue
        if y_end - y_start < _HINT_MIN_HEIGHT or page in spans:
            continue
        spans[page] = ParsedSpan(
            page_number=page,
            part=SpanPart.QUESTION,
            bbox={"x": _HINT_X, "y": float(y_start), "width": _HINT_WIDTH, "height": float(y_end - y_start)},
        )
    return tuple(spans[page] for page in sorted(spans))


def normalize_question(
    raw: dict[str, Any],
    *,
    sections: list[ParsedSection],
    page_count: int,
    allowed_tags: Iterable[str],
) -> tuple[ParsedQuestion, dict[str, Any]]:
    """一道 ``question`` 事件的 ``question`` 字段（原始 dict）→ ``ParsedQuestion``。

    ``sections`` 就地可变——模块顶部说明了为什么（找不到 ``sectionLabel`` 时在这里追加新节）。

    题号不合法（不匹配 ``^[1-9]\\d*$``）时抛 ``ExtractionProtocolError``，与
    ``lib/document-extraction.ts:99-100`` 的 ``throw new Error(...)`` 同构——是否把这次失败计入
    某份文档级的"discarded 题号"诊断列表，是调用方（跨多道题编排、不在本模块职责内）的事：本函数
    一次只处理一道题，没有"跨题目的丢弃列表"可以塞。

    返回值第二项是诊断 dict，目前只有 ``discardedAssets`` 一个键——模块顶部"返回形状"一节有完整
    说明。
    """
    number = str(raw.get("number", "")).strip()
    if not is_valid_question_number(number):
        raise ExtractionProtocolError(f"模型返回非法题号：{number or '空值'}", number=number)
    allowed = frozenset(allowed_tags)

    section_label = raw.get("sectionLabel")
    section_label = section_label if isinstance(section_label, str) else ""
    _resolve_section(section_label, sections)

    images, discarded_assets = _normalize_assets(raw.get("assets"), page_count=page_count)
    source_pages = _distinct_pages(raw.get("sourcePages"), page_count)
    page_number = _resolve_page_number(
        raw, page_count=page_count, source_pages=source_pages, images=images
    )

    stem_raw = raw.get("stem")
    stem = strip_leading_question_number(str(stem_raw) if stem_raw is not None else "", number)

    answer_raw = raw.get("answer")
    analysis_raw = raw.get("analysis")
    score = _finite_number(raw.get("score"))

    question = ParsedQuestion(
        section_label=section_label,
        number=number,
        type=_resolve_type(raw.get("type")),
        stem=stem,
        options=_normalize_options(raw.get("options")),
        answer=str(answer_raw) if answer_raw is not None else "",
        analysis=str(analysis_raw) if analysis_raw is not None else "",
        score=score,
        page_number=page_number,
        source_pages=source_pages,
        images=images,
        tags=_normalize_tags(raw.get("tags"), allowed),
        confidence=_resolve_confidence(raw.get("confidence")),
        # 这个模块只处理视觉路径的原始 JSON——视觉要么直接读到明确的答案，要么没有这个
        # 概念，从不产出"从解析文字回抽"这个信号（那是路径 A 独有的步骤，见
        # schema.py::ParsedQuestion.answer_source 的说明）。
        answer_source=None,
        spans=_normalize_region_hints(raw.get("regionHints"), page_count=page_count),
    )
    return question, {"discardedAssets": discarded_assets}
