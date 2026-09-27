"""交叉校验层——docs/rebuild/08b §六：纯函数，不调模型。输入两条独立路径各自的
``ParsedQuestion``，逐字段比对，输出一致性判定与差异明细。

## 与 ``normalize.py`` 的关系（刻意不复用）

``normalize.py`` 的 ``normalize_question()`` 是"模型原始 JSON → ``ParsedQuestion``"，
服务于单一路径（视觉）自己的归一化需求（bbox 夹逼、题号切分……）。本模块的
``normalize_text()`` 是完全不同的东西——"比较两个已经构造好的 ``ParsedQuestion`` 时，
把文本折叠成可比较的规范形式"，只用于相似度/精确比较，不产出任何落库字段。两者除了
都叫"normalize"之外没有共享逻辑，故意分开在两个模块里，不要合并。

## normalize_text() 的移植来源

从旧系统 ``lib/question-variations.ts:16-18`` 的 ``comparableStem`` 逐字符移植：

```ts
function comparableStem(value: string) {
  return value.normalize("NFKC").toLocaleLowerCase("zh-CN")
    .replace(/[\\s，。！？；：、,.!?;:'"“”‘’（）()【】\\[\\]]+/g, "");
}
```

唯一差异：旧 JS 用 ``.toLocaleLowerCase("zh-CN")``（locale 相关），这里用 Python 的
``.lower()``（locale 无关）——中文本身没有大小写，这条差异只影响掺杂在中文里的拉丁字母，
在两种实现下大小写折叠结果一致，不构成行为分叉。

## 一致性等级（08b 文档 §6.1）

``compare_question()`` 只产出 ``both_agree``/``conflict``/``vision_only``/``text_only``
四种——``vision_single``（无法交叉校验，整份文档降级）是文档级判定，由调用方
（``degrade.should_degrade_to_vision_single()`` 为真时）直接短路，不会走到这个函数。

## questions_only 的豁免（08b 文档 §7.2）

纯试卷两路的 ``answer`` 字段恒为空，按字面比较会"一致"（都是空）从而掩盖了"这本来就是
没有答案的文档"这个事实，也可能被判定为"都不一致"从而制造毫无意义的人工复核负担。
``content_kind == QUESTIONS_ONLY`` 时整体跳过 ``answer`` 字段的比较——不产出对应的
``FieldDiff``，既不计入"一致"也不计入"不一致"，这道题的一致性判定完全由其余字段决定。

## 图片维度的四项裁决（08b 文档 §6.3）

``compare_images()`` 独立于上面的 7 个文本字段：位置与像素路径 A 精确、路径 B 只是模型
估算，裁决取 A（调用方落库时直接用 ``text_image`` 的坐标，本函数不产出新坐标，"取 A"
体现在返回值本身就带着 ``text_image``，不需要额外标记）；角色取 B（模型的语义判断比
几何规则更可信）；图片归属（这张图对应哪一道题的哪一张图）与选项字母映射不一致时一律
转人工——两条路径给出的候选图片先按 ``option_key``（图片选项的字母是比几何重叠更强的
信号）精确匹配，再按 bbox 重叠度贪心匹配剩余部分，匹配不上的算作单侧独有，同样需要
人工确认。

## 08b 第二阶段：清单驱动核实协议下的一致性判定（新增，不改上面的 ``compare_question()``）

真实基准测试发现，旧协议"视觉独立整卷抽取，事后按 (节,题号) 配对比较"这套设计有两个
根本问题：① 视觉自报的 ``questionCount`` 与实际输出数量高频对不上（协议本身不可靠，
换更强模型复现出完全相同的失败结构）；② 即使抽取成功，两条路径各自独立生造的节标签
也不保证字面一致，导致 ``question_match_key()`` 配对失败、``both_agree`` 恒为 0%。

新协议（见 ``manifest.py``）让视觉不再自己数、自己分节——路径 A 先构造一份带稳定 id
的"清单"，视觉对清单里每一条逐一核实（``confirm``/``correct``/``not_visible``），
另外可以上报清单之外的新题（``extra``）。``derive_agreement()`` 是这份"核实结果"到
``ExtractionAgreement`` 的映射：

- ``confirm``——视觉明确认可路径 A 的转录，``BOTH_AGREE``，不产出 diff。
- ``correct``——视觉指出了具体哪些字段不对；复用上面已有的 ``_compare_fields()``/
  ``compare_images()`` 生成 diff 供审核页展示差异，一致性等级由 diff 决定：有 diff 判
  ``CONFLICT``，**7 个字段全部一致（空 diff）判 ``BOTH_AGREE``**——决策 25（10d）。原设计是
  「``correct`` 这个动作本身就宣告不一致」，但真实跑批（2023答案，DeepSeek-V4.1-Flash）里模型
  对 71 条全部回 ``correct``，其中 50 条纠正后与文字层逐字段一致：动作本身不可靠，审核台上这些
  "冲突"没有任何差异可处理。清单驱动协议里两侧天然已经配好对（按 manifestId），用 diff 判定
  不会重新引入旧协议"配不上对就被当成一致"的问题——那个问题出在配对，不在判定。
- ``not_visible``——视觉在页面上确实没找到路径 A 认为存在的这道题。这不是"视觉的流
  里沉默"（那是 ``TEXT_ONLY`` 的语义，见 ``_ingest_text_only_questions``），而是视觉
  明确表过态"我看了，没有"——两条路径对"这道题是否存在/是否是这个样子"有实质分歧，
  语义上更接近 ``CONFLICT`` 而不是"单侧独有"，同样需要转人工，产出一条专门的 diff
  说明原因。
- 清单条目从未被回应（协议解析层的事，不在这个函数里处理）——复用现有
  ``ExtractionAgreement.TEXT_ONLY`` 语义，走 ``_ingest_text_only_questions`` 同一条
  落库路径，见 ``service.py``。
- ``extra``（视觉上报清单之外的新题）——复用现有 ``ExtractionAgreement.VISION_ONLY``
  语义，走 ``_handle_question`` 里"文本侧找不到匹配"那一分支同样的落库路径。

四种 agreement 的**取值域完全不变**（还是这同一个 5 值枚举），只是新协议下"怎么算出
这个值"换了一套判法——旧协议靠事后比较两份独立解析结果，新协议靠视觉对已知条目的
核实动作直接决定，diff 计算这一半机器完全复用，没有重新发明。
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from difflib import SequenceMatcher
from enum import StrEnum
from typing import Any, Final

from jianti_domains.enums import AnswerSource, ContentKind, ExtractionAgreement, QuestionType
from jianti_domains.ingestion.schema import ParsedImage, ParsedQuestion

#: 相似度阈值——08b 文档 §6.2：「相似度阈值 0.95 而非 0.8；答案字段用精确比较」。
SIMILARITY_THRESHOLD: Final = 0.95

#: 10d §五「可疑纠正」：题干被改到与文字层相似度低于这个值——不像是"修正 OCR 误差"，更像是
#: 视觉读错了题或串了题。这类 diff 带 ``suspicious``，审核台单独标注。
SUSPICIOUS_SIMILARITY: Final = 0.6

_DIGITS_RE: Final = re.compile(r"\d+(?:\.\d+)?")

#: comparableStem 的标点/空白字符集合，逐字符对齐 lib/question-variations.ts:16-18
#: 的正则——中英文标点、直/弯引号、中英文括号全部覆盖，见模块 docstring。
_PUNCT_AND_SPACE: Final = re.compile(
    r"""[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]]+"""
)

#: 答案字母集合比较只认 A-H（旧提示词/新提示词的选项字母上限，见 prompts.py），
#: 大小写不敏感——比较前统一转大写。
_ANSWER_LETTER_RE: Final = re.compile(r"[A-H]")
#: 10d：答案里「作为选项字母出现」的字母——行首或分隔符（┋、逗号、顿号、空白）之后、后面紧跟句点/顿号/
#: 分隔符/行尾。「C. Beijing」只取 C，不把 Beijing 的 B 也算进去；「C.不太可能」取 C；「A┋C」取 A、C。
_OPTION_KEY_IN_ANSWER_RE: Final = re.compile(r"(?:^|(?<=[┋,，、;；\s]))([A-H])(?=[.．、]|[┋,，、;；\s]|$)")
_BARE_LETTERS_RE: Final = re.compile(r"[A-H]+")


def answer_letters(answer: str) -> frozenset[str]:
    """选择题答案的字母集合。纯字母（「AC」「DE」）按每个字母算；否则只取作为选项字母出现的那些；
    两种都取不到时退回旧口径（全部 A-H 字母），不让一个格式奇怪的答案变成空集而"碰巧一致"。"""
    compact = re.sub(r"\s+", "", answer.upper())
    if _BARE_LETTERS_RE.fullmatch(compact):
        return frozenset(compact)
    keys = frozenset(_OPTION_KEY_IN_ANSWER_RE.findall(answer.upper().strip()))
    return keys or frozenset(_ANSWER_LETTER_RE.findall(answer.upper()))

#: 图片按 bbox 重叠度匹配时的最低重叠比例（IoU）——低于此值不认为是同一张图，
#: 判定为单侧独有。取值比 0 宽松、比"必须完全重合"严格得多，因为路径 A 是精确坐标、
#: 路径 B 是模型估算坐标，两者对同一张图的读数不会逐像素相同。
_IMAGE_OVERLAP_THRESHOLD: Final = 0.3


def normalize_text(value: str) -> str:
    """NFKC 归一化 + 小写折叠 + 去除空白与标点，供相似度/精确比较使用。

    不用于任何落库字段——纯粹的比较态。
    """
    folded = unicodedata.normalize("NFKC", value).lower()
    return _PUNCT_AND_SPACE.sub("", folded)


def _similarity(a: str, b: str) -> float:
    """字符级相似度——``difflib.SequenceMatcher.ratio()``，两侧先各自 ``normalize_text``。"""
    return SequenceMatcher(None, normalize_text(a), normalize_text(b)).ratio()


def _strip_leading_zeros(number: str) -> str:
    stripped = number.lstrip("0")
    return stripped or "0"


def question_match_key(section_label: str, number: str) -> tuple[str, str]:
    """把一道题的「节 + 题号」折叠成配对用的键——服务层用它在路径 A 与路径 B 各自的题目
    集合之间找到"同一道题"，本模块自己的字段比对（``_compare_fields`` 的 section_label/
    number 两条）用它做归一化比较的基准。两处共用同一个函数，避免"匹配用一套归一化、
    比较用另一套"这种不一致——那会让配对本身就基于跟最终比较结果不同的判据。

    节标签暂时只做原样比较（08b 文档 §6.2 对"节归属"给的口径是"精确"，不是"归一化后
    精确"），但仍然过一遍 ``normalize_text``——两条路径对同一个节标签，字面上可能有
    全角/半角或首尾空白这类无意义差异，直接用未归一化的原文做配对键，会让这类差异从
    "本该配对成功、内容比较时才发现不一致"错误地退化成"连配对都没配上"（结果是这道题
    两侧都被判定成 vision_only/text_only，而不是 conflict——丢失的是"两路其实都识别到了
    这道题，只是节名读法不同"这个更准确的信号）。
    """
    return normalize_text(section_label), _strip_leading_zeros(number)


def _compare_answer(text_answer: str, vision_answer: str, question_type: QuestionType) -> bool:
    """答案比较——选择题按字母集合比较（忽略顺序），非选择题按归一化后的文本精确比较。

    08b 文档原文只给了「字母集合比较，忽略顺序」这一种口径，本身是针对客观题（单选/
    多选）写的；主观题（填空/解答）的答案是任意文本，没有字母可提取，这里补一条合理
    的兜底：退回归一化后的精确文本比较，不是文档明文规定，但没有这条兜底主观题的答案
    字段会永远比较不出任何结果。
    """
    if question_type in (QuestionType.SINGLE, QuestionType.MULTIPLE):
        text_letters = answer_letters(text_answer)
        vision_letters = answer_letters(vision_answer)
        return text_letters == vision_letters
    return normalize_text(text_answer) == normalize_text(vision_answer)


def _compare_options(
    text_options: tuple[Any, ...], vision_options: tuple[Any, ...]
) -> tuple[bool, float | None]:
    """选项内容比较——按 ``key``（A/B/C/D）配对后逐项算相似度，取最小值代表整体相似度。

    选项 key 集合不一致（题号切分或选项识别本身就分歧）直接判定不一致，不计算相似度
    （``similarity=None``——没有可比较的配对，给一个数字反而是假精确）。
    """
    text_by_key = {o.key: o.content for o in text_options}
    vision_by_key = {o.key: o.content for o in vision_options}
    if text_by_key.keys() != vision_by_key.keys():
        return False, None
    if not text_by_key:
        return True, 1.0
    similarities = [_similarity(text_by_key[k], vision_by_key[k]) for k in text_by_key]
    worst = min(similarities)
    return worst >= SIMILARITY_THRESHOLD, worst


@dataclass(frozen=True, slots=True)
class FieldDiff:
    """一个不一致字段的明细，供审核页并排展示——08b 文档 §6.4。落库对应
    ``question_extraction_variants.field_diff``。
    """

    field: str
    text_value: Any | None
    vision_value: Any | None
    similarity: float | None = None
    #: 10d §五：这条差异里视觉一侧的值像是凭空出来的（见 ``_compare_fields``），审核台标「可疑纠正」。
    suspicious: bool = False


@dataclass(frozen=True, slots=True)
class ImageComparison:
    """一对匹配上的图片（或单侧独有的图片）的四维裁决结果——08b 文档 §6.3。

    ``role_agrees``/``option_key_agrees`` 为 ``None`` 表示这张图在对方那条路径里找不到
    匹配项（单侧独有），此时无从比较角色/字母映射，直接判定 ``needs_human_review``。
    """

    text_image: ParsedImage | None
    vision_image: ParsedImage | None
    role_agrees: bool | None
    option_key_agrees: bool | None
    needs_human_review: bool


def _bbox_overlap(a: ParsedImage, b: ParsedImage) -> float:
    """两个百分比 bbox 的 IoU（交集面积 / 并集面积），无重叠时为 0。"""
    ax2, ay2 = a.x + a.width, a.y + a.height
    bx2, by2 = b.x + b.width, b.y + b.height
    ix = max(0.0, min(ax2, bx2) - max(a.x, b.x))
    iy = max(0.0, min(ay2, by2) - max(a.y, b.y))
    intersection = ix * iy
    if intersection <= 0:
        return 0.0
    union = a.width * a.height + b.width * b.height - intersection
    return intersection / union if union > 0 else 0.0


def _arbitrate_pair(text_image: ParsedImage, vision_image: ParsedImage) -> ImageComparison:
    role_agrees = text_image.role_hint == vision_image.role_hint
    option_key_agrees = text_image.option_key == vision_image.option_key
    return ImageComparison(
        text_image=text_image,
        vision_image=vision_image,
        role_agrees=role_agrees,
        option_key_agrees=option_key_agrees,
        needs_human_review=not (role_agrees and option_key_agrees),
    )


def compare_images(
    text_images: tuple[ParsedImage, ...], vision_images: tuple[ParsedImage, ...]
) -> tuple[ImageComparison, ...]:
    """图片维度的四项裁决——见模块 docstring「图片维度的四项裁决」一节。"""
    text_pool = list(text_images)
    vision_pool = list(vision_images)
    results: list[ImageComparison] = []

    # 第一轮：option_key 精确匹配——图片选项的字母是比几何重叠更强的信号。
    for vimg in list(vision_pool):
        if vimg.option_key is None:
            continue
        match = next((t for t in text_pool if t.option_key == vimg.option_key), None)
        if match is not None:
            text_pool.remove(match)
            vision_pool.remove(vimg)
            results.append(_arbitrate_pair(match, vimg))

    # 第二轮：按 bbox 重叠度贪心匹配剩余图片，每轮只认全局最佳的一对。
    while text_pool and vision_pool:
        best_pair: tuple[ParsedImage, ParsedImage] | None = None
        best_overlap = 0.0
        for t in text_pool:
            for v in vision_pool:
                overlap = _bbox_overlap(t, v)
                if overlap > best_overlap:
                    best_overlap = overlap
                    best_pair = (t, v)
        if best_pair is None or best_overlap < _IMAGE_OVERLAP_THRESHOLD:
            break
        t, v = best_pair
        text_pool.remove(t)
        vision_pool.remove(v)
        results.append(_arbitrate_pair(t, v))

    # 剩余未匹配——单侧独有，判定为需要人工确认（可能是漏检，也可能是某条路径的误报）。
    for t in text_pool:
        results.append(
            ImageComparison(t, None, role_agrees=None, option_key_agrees=None, needs_human_review=True)
        )
    for v in vision_pool:
        results.append(
            ImageComparison(None, v, role_agrees=None, option_key_agrees=None, needs_human_review=True)
        )

    return tuple(results)


def _introduces_new_numbers(text_value: str, vision_value: str) -> bool:
    """视觉一侧出现了文字层里完全没有的数字——文字层是原卷逐字的文本，数字对不上最可能是视觉读错
    或编造（「分值0.5分」「300:1」这类数字都在文字层里）。"""
    return bool(set(_DIGITS_RE.findall(vision_value)) - set(_DIGITS_RE.findall(text_value)))


def _compare_fields(
    text_q: ParsedQuestion, vision_q: ParsedQuestion, *, content_kind: ContentKind
) -> list[FieldDiff]:
    """逐字段比对。``suspicious``（10d §五）只在三种情形下标：题干相似度 < ``SUSPICIOUS_SIMILARITY``；
    题干/选项/答案里出现了文字层没有的数字；选择题答案里出现了本题没有的选项字母。"""
    diffs: list[FieldDiff] = []

    if text_q.section_label != vision_q.section_label:
        diffs.append(FieldDiff("section_label", text_q.section_label, vision_q.section_label))

    text_number = _strip_leading_zeros(text_q.number)
    vision_number = _strip_leading_zeros(vision_q.number)
    if text_number != vision_number:
        diffs.append(FieldDiff("number", text_number, vision_number))

    stem_similarity = _similarity(text_q.stem, vision_q.stem)
    if stem_similarity < SIMILARITY_THRESHOLD:
        suspicious = stem_similarity < SUSPICIOUS_SIMILARITY or _introduces_new_numbers(
            text_q.stem, vision_q.stem
        )
        diffs.append(
            FieldDiff("stem", text_q.stem, vision_q.stem, similarity=stem_similarity, suspicious=suspicious)
        )

    if len(text_q.options) != len(vision_q.options):
        diffs.append(FieldDiff("option_count", len(text_q.options), len(vision_q.options)))
    else:
        options_ok, options_similarity = _compare_options(text_q.options, vision_q.options)
        if not options_ok:
            text_contents = " ".join(o.content for o in text_q.options)
            vision_contents = " ".join(o.content for o in vision_q.options)
            diffs.append(
                FieldDiff(
                    "options",
                    tuple((o.key, o.content) for o in text_q.options),
                    tuple((o.key, o.content) for o in vision_q.options),
                    similarity=options_similarity,
                    suspicious=_introduces_new_numbers(text_contents, vision_contents),
                )
            )

    # 决策 21 / 08b 文档 §7.2：questions_only 文档整体豁免答案字段，不产出这条 diff。
    if content_kind is not ContentKind.QUESTIONS_ONLY:
        if not _compare_answer(text_q.answer, vision_q.answer, text_q.type):
            suspicious = _introduces_new_numbers(text_q.answer, vision_q.answer)
            if text_q.type in (QuestionType.SINGLE, QuestionType.MULTIPLE) and text_q.options:
                keys = {o.key.upper() for o in text_q.options}
                letters = set(answer_letters(vision_q.answer))
                suspicious = suspicious or bool(letters - keys)
            diffs.append(FieldDiff("answer", text_q.answer, vision_q.answer, suspicious=suspicious))

    if text_q.score != vision_q.score:
        diffs.append(FieldDiff("score", text_q.score, vision_q.score))

    if any(c.needs_human_review for c in compare_images(text_q.images, vision_q.images)):
        diffs.append(FieldDiff("images", len(text_q.images), len(vision_q.images)))

    return diffs


@dataclass(frozen=True, slots=True)
class QuestionComparison:
    """一道题交叉校验的完整结果——落库对应 ``question_extraction_variants`` 的
    ``agreement``/``field_diff``/``answer_source`` 三列（两条路径各一行，取值相同，
    见 08b 文档 §6.4 与 ``jianti_adapters.db.models.bank.QuestionExtractionVariant``）。
    """

    agreement: ExtractionAgreement
    field_diffs: tuple[FieldDiff, ...]
    answer_source: AnswerSource | None


def compare_question(
    text_question: ParsedQuestion | None,
    vision_question: ParsedQuestion | None,
    *,
    content_kind: ContentKind,
) -> QuestionComparison:
    """交叉校验入口——两条路径各自对同一道题（已经按节/题号配对好）的解析结果。

    调用方负责配对（哪一道文本题对应哪一道视觉题）与降级判定（整份文档没有可用的路径 A
    结果时，根本不应该调用这个函数，直接使用 ``ExtractionAgreement.VISION_SINGLE``）——
    本函数只处理"至少一侧存在"的三种情形：只有一侧（``vision_only``/``text_only``）、
    两侧都有（比较后得到 ``both_agree``/``conflict``）。

    ``answer_source`` 只可能来自路径 A（视觉路径的 ``ParsedQuestion.answer_source``
    恒为 ``None``，见 ``normalize.py``），三种情形下都直接透传 ``text_question`` 的值——
    这是一个与"两路是否一致"完全独立的维度（决策 21：一道题可以是"两路一致、已自动
    入库、但答案是从解析文字回抽出来的、权重较低"）。
    """
    if text_question is None and vision_question is None:
        raise ValueError("compare_question 需要至少一侧有值")

    answer_source = text_question.answer_source if text_question is not None else None

    if text_question is None:
        return QuestionComparison(ExtractionAgreement.VISION_ONLY, (), answer_source)
    if vision_question is None:
        return QuestionComparison(ExtractionAgreement.TEXT_ONLY, (), answer_source)

    diffs = tuple(_compare_fields(text_question, vision_question, content_kind=content_kind))
    agreement = ExtractionAgreement.CONFLICT if diffs else ExtractionAgreement.BOTH_AGREE
    return QuestionComparison(agreement, diffs, answer_source)


# ── 08b 第二阶段：清单驱动核实协议 ────────────────────────────────


class VerifyAction(StrEnum):
    """视觉对一条清单条目（``manifest.ManifestItem``）的核实结果——由
    ``stream_parser.py`` 从 ``verify`` 事件解析出来，`derive_agreement()` 据此决定
    一致性等级，见模块 docstring「08b 第二阶段」一节。"""

    CONFIRM = "confirm"
    CORRECT = "correct"
    NOT_VISIBLE = "not_visible"


def derive_agreement(
    action: VerifyAction,
    text_question: ParsedQuestion,
    corrected_question: ParsedQuestion | None,
    *,
    content_kind: ContentKind,
) -> QuestionComparison:
    """新协议下的一致性判定——见模块 docstring「08b 第二阶段」一节的完整映射表。

    ``text_question`` 是路径 A 对这道题的原始解析结果（``manifest.ManifestItem.
    question``）。``corrected_question`` 只在 ``action is CORRECT`` 时有意义：调用方
    （``service.py``）拿 ``text_question`` 与视觉回应里明确纠正过的字段合成出的一个
    "视觉认为正确"的 ``ParsedQuestion``——本函数只负责拿这两个对象去跑现有的
    ``_compare_fields()``/``compare_images()``，不关心"怎么合成出来的"这件事。
    ``action is CORRECT`` 时传 ``None`` 是调用方的编程错误，直接抛错而不是静默退化成
    没有 diff 的 ``CONFLICT``——那会让审核页拿到一条"不一致但说不出哪里不一致"的
    无意义结果。
    """
    answer_source = text_question.answer_source

    if action is VerifyAction.CONFIRM:
        return QuestionComparison(ExtractionAgreement.BOTH_AGREE, (), answer_source)

    if action is VerifyAction.NOT_VISIBLE:
        # 视觉明确表过态"我看了页面，没有这道题"——不是"流里沉默"（TEXT_ONLY 的语义），
        # 是对"这道题是否存在/是否是这个样子"的实质分歧，产出一条专门的 diff 说明原因，
        # 而不是留一个空 diff 列表让审核页看不出为什么被标成不一致。
        diff = FieldDiff("existence", "path_a_found_it", "vision_reported_not_visible")
        return QuestionComparison(ExtractionAgreement.CONFLICT, (diff,), answer_source)

    # action is VerifyAction.CORRECT
    if corrected_question is None:
        raise ValueError("VerifyAction.CORRECT 需要提供 corrected_question，不能是 None")
    diffs = tuple(_compare_fields(text_question, corrected_question, content_kind=content_kind))
    # 决策 25（10d）：纠正后 7 个字段全部一致 = 两路一致（08b §6.1「全字段一致」的定义本身）。
    agreement = ExtractionAgreement.CONFLICT if diffs else ExtractionAgreement.BOTH_AGREE
    return QuestionComparison(agreement, diffs, answer_source)
