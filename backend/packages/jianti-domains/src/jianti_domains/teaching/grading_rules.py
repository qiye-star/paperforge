"""自动给分的模型输出校验（docs/plan/13 R9）。

顺序：去围栏与前后杂字（``_extract_object``）→ 顶层必须是对象 → ``score`` 为有限数且
``0 ≤ score ≤ maxScore`` → ``maxScore`` 等于输入 → ``keyPoints`` 1~12 条（``point`` 1~200 字、
``earned`` 布尔）→ ``comment`` 1~500 字 → ``confidence`` ∈ [0, 1]。
分数向下取到 0.5 的整数倍（``scoring.quantize_half``，与多选部分分同一个函数），置信度向下取到千分位。
任何一条不过都抛 ``GradingOutputInvalidError``（502，可重试，按运行级退避），
``extra["reason"]`` 标明是哪一条——调用方与测试按 ``reason`` 区分，不按文案（后端硬规则）。

## 越界分数为什么不夹

「给满分」类注入得逞时最常见的症状就是分数不守约束（13/12、100 分制）。把 13 夹成 12 等于替注入者把分数改成了
一个合法的满分，校验层反而成了帮凶；判无效、按运行级退避重试，到上限仍越界就整次运行判失败、
未出结果的题交给教师手工打分（R20），这才是安全的默认。
``maxScore`` 必须回填成输入值也是同一个用意：模型若把满分「改」了，说明它在按别人的评分标准打分。

## 无标准答案的题

``has_standard_answer=False``（``answer_status = missing``）时提示词要求 ``score: null``，
这里**不看** ``score`` 字段、一律丢弃（``ParsedGrade.score = None``）：没有标准答案，模型给出的任何分数
都没有依据，教师必须手工打分。
不去校验一个注定被扔掉的值——为它判无效只会平白多花一次重试。``maxScore``、要点与评语照常校验。

数值只认 JSON 数（``int``/``float``，排除 ``bool``）：R9 写的是「为数」，不像变式审校那样兼容数字字符串——
批改是新协议，没有旧实现要兼容。``json.loads`` 会把 ``NaN``/``Infinity`` 解成 float，必须先挡掉非有限值，否则
与 ``Decimal`` 比较时才炸。
"""

from __future__ import annotations

import json
import math
import re
import unicodedata
from dataclasses import dataclass
from decimal import ROUND_FLOOR, Decimal
from typing import Any, Final

from jianti_core.errors import GradingOutputInvalidError
from jianti_domains.json_output import bounded_text, strip_fence
from jianti_domains.teaching.scoring import quantize_half

MIN_KEY_POINTS: Final = 1
MAX_KEY_POINTS: Final = 12
KEY_POINT_MAX_LENGTH: Final = 200
COMMENT_MAX_LENGTH: Final = 500

#: ``submission_scores.ai_confidence`` 是 ``Numeric(4,3)``。
_CONFIDENCE_STEP: Final = Decimal("0.001")


@dataclass(frozen=True, slots=True)
class KeyPoint:
    point: str
    earned: bool


@dataclass(frozen=True, slots=True)
class ParsedGrade:
    """校验通过的一次给分。``score`` 为 ``None`` 只出现在无标准答案的题上。"""

    score: Decimal | None
    comment: str
    key_points: tuple[KeyPoint, ...]
    confidence: Decimal


def _invalid(reason: str, detail: str) -> GradingOutputInvalidError:
    return GradingOutputInvalidError(f"自动给分结果无效：{detail}", reason=reason)


def _finite_number(value: object) -> Decimal | None:
    """JSON 数 → ``Decimal``；``bool``、字符串、非有限值 → ``None``。

    ``Decimal(str(float))`` 取最短往返表示（``7.8`` → ``Decimal("7.8")``），不会把二进制误差带进分数。
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return Decimal(str(value))


def _key_points(value: object) -> tuple[KeyPoint, ...]:
    if not isinstance(value, list) or not MIN_KEY_POINTS <= len(value) <= MAX_KEY_POINTS:
        raise _invalid("key_points", f"得分要点须为 {MIN_KEY_POINTS}~{MAX_KEY_POINTS} 条")
    points: list[KeyPoint] = []
    for index, raw in enumerate(value, start=1):
        entry = raw if isinstance(raw, dict) else {}
        point = bounded_text(entry.get("point"), KEY_POINT_MAX_LENGTH, required=True)
        earned = entry.get("earned")
        if point is None or not isinstance(earned, bool):
            raise _invalid("key_point", f"第 {index} 条得分要点无效")
        points.append(KeyPoint(point=point, earned=earned))
    return tuple(points)


#: 任何引号形式的 ``score`` 键：ASCII 双 / 单引号、中文弯引号。出现在候选之前的文字里即说明「外层对象写坏了、
#: 候选是嵌在里面的东西」。
_SCORE_KEY_TEXT: Final = re.compile("[\"'“”‘’]score[\"'“”‘’]")

#: LaTeX 的转义花括号 ``\\{`` / ``\\}``（分段函数 ``\\left\\{ … \\right.``、集合 ``\\{1,2\\}``）
#: 不是结构花括号，数「前文花括号成对」之前先去掉（终审 B-I2）。
_ESCAPED_BRACE: Final = re.compile(r"\\[{}]")


#: ``\uXXXX`` 转义（JSON 字符串里的写法）；统计 ``score`` 之前先解开，``"score"`` 就藏不住。
_UNICODE_ESCAPE: Final = re.compile(r"\\u([0-9a-fA-F]{4})")
#: 作为一个词出现的 ``score``：前后不能紧挨 ASCII 字母 / 下划线——``maxScore`` 不算，``给score2分``
#: （中文紧贴）算。不用 ``\b``：CJK 字符在 Python 里也是 ``\w``，``\b`` 会漏掉中文紧贴的写法。
_SCORE_WORD: Final = re.compile(r"(?<![A-Za-z_])score(?![A-Za-z_])", re.IGNORECASE)


def _score_word_count(content: str) -> int:
    """T6c 修复轮 3（控制者规则）：NFKC 归一（全角字母、全角引号 → 半角）、解开 ``\\uXXXX`` 后，
    ``score`` 这个词出现几次。兜底路径要求恰好 1 次——就是候选对象自己的键；多出来的任何一次
    （外层坏掉的评分对象、换了引号 / 转义 / 大小写的键、「我给 score 2 分」这类纯文字）都说明
    输出里不止一份评分，判无效重试。
    """
    normalized = unicodedata.normalize("NFKC", content)
    normalized = _UNICODE_ESCAPE.sub(lambda match: chr(int(match.group(1), 16)), normalized)
    return len(_SCORE_WORD.findall(normalized))


def _extract_object(content: str) -> dict[str, Any] | None:
    """先按整段（可带首尾围栏）解析；不行再走一次**收紧过的**兜底。

    兜底只为一种情况服务：模型在 JSON **之前**写了说明文字或 LaTeX（``\\frac{1}{2}``——T6b 审查遗留 (a)：原来取
    「第一个 ``{`` 到最后一个 ``}``」整段，这种输出每次都解析失败、白白重试到上限）。做法是从每个 ``{`` 起
    ``raw_decode``，解析成功就跳到这个值的末尾继续（只看顶层，``keyPoints`` 条目不会成为候选；``{1}``、``{x}``
    这类 LaTeX 花括号解析不成 JSON，直接略过），候选必须同时满足（T6c 审查 Important 1，控制者给的规则）：

    1. 是对象、含 ``score`` 键（无标准答案时是 ``"score": null``，键仍在）；
    2. **以整段输出的最后一个 ``}`` 结尾**，其后的文字不含任何 ``{``/``}``——空白、围栏、「以上。」这类普通
       说明照常放行（控制者裁定，T6c 修复轮 2），带花括号的尾随解释一律判无效（后面的花括号可能是另一段对象，
       不猜）；
    3. 候选之前的文字里**不出现任何引号形式的 ``score`` 键**——否则多半是外层评分对象写坏了（模型把学生伪造的
       JSON 原样抄进 ``comment``、没转义），候选只是嵌在里面的那段伪造满分，绝不能收；
    4. 满足以上的恰好一个。

    宁可判无效（``GradingOutputInvalidError`` 可重试），也不去猜哪段才是真的评分。

    整段本身是合法 JSON 但不是对象（数组、数字……）时不走兜底——R9「顶层必须是对象」；同理，候选紧贴在
    ``[`` 与 ``]`` 之间（``结果：[{…}]``）也不拆包（第 2 条已经挡住，这里显式再写一遍）。
    """
    try:
        whole = json.loads(strip_fence(content))
    except (ValueError, RecursionError):
        pass
    else:
        return whole if isinstance(whole, dict) else None

    if _score_word_count(content) != 1:
        return None

    last_brace = content.rfind("}")
    # 最后一个 ``}`` 之后天然没有 ``}``，只需再确认没有 ``{``。
    if last_brace == -1 or "{" in content[last_brace + 1 :]:
        return None

    decoder = json.JSONDecoder()
    candidates: list[tuple[dict[str, Any], int]] = []
    position = content.find("{")
    while position != -1:
        try:
            value, end = decoder.raw_decode(content, position)
        except (ValueError, RecursionError):
            position = content.find("{", position + 1)
            continue
        if isinstance(value, dict) and "score" in value and end == last_brace + 1:
            candidates.append((value, position))
        position = content.find("{", end)

    if len(candidates) != 1:
        return None
    value, start = candidates[0]
    prefix = content[:start]
    # 候选之前的花括号必须成对（比控制者规则多一条，修复轮 3）：前文有没闭合的 ``{``，说明候选
    # 嵌在一个写坏的外层对象里——哪怕外层没有 score 键（复审 probe2 的 A2），也不是干净的输出。
    # LaTeX 的 ``\\frac{1}{2}`` 成对，不受影响；``\\left\\{`` 这类转义花括号先去掉再数
    # （终审 B-I2：原来它被当成一个没闭合的 ``{``，分段函数的合法输出每次判无效）。
    # 去掉转义的 ``\\}`` 也让它没法被拿来「配平」写坏的外层对象。
    structural = _ESCAPED_BRACE.sub("", prefix)
    if (
        _SCORE_KEY_TEXT.search(prefix)
        or prefix.rstrip().endswith("[")
        or structural.count("{") != structural.count("}")
    ):
        return None
    return value


def parse_grade(content: str, *, max_score: Decimal, has_standard_answer: bool) -> ParsedGrade:
    """校验模型输出并归一化；失败抛 ``GradingOutputInvalidError``。"""
    root = _extract_object(content)
    if root is None:
        raise _invalid("not_object", "不是 JSON 对象")

    score: Decimal | None = None
    if has_standard_answer:
        score = _finite_number(root.get("score"))
        if score is None:
            raise _invalid("score", "分数缺失或不是数")
        if not Decimal(0) <= score <= max_score:
            raise _invalid("score_range", "分数超出 0 到满分的范围")

    declared_max = _finite_number(root.get("maxScore"))
    if declared_max is None or declared_max != max_score:
        raise _invalid("max_score", "满分与题目不一致")

    key_points = _key_points(root.get("keyPoints"))

    comment = bounded_text(root.get("comment"), COMMENT_MAX_LENGTH, required=True)
    if comment is None:
        raise _invalid("comment", f"评语须为 1~{COMMENT_MAX_LENGTH} 字")

    confidence = _finite_number(root.get("confidence"))
    if confidence is None or not Decimal(0) <= confidence <= Decimal(1):
        raise _invalid("confidence", "置信度须在 0 到 1 之间")

    return ParsedGrade(
        score=quantize_half(score) if score is not None else None,
        comment=comment,
        key_points=key_points,
        # 向下取：0.6999 不能被四舍五入成 0.700 而躲过低置信度高亮（LOW_CONFIDENCE_THRESHOLD）。
        confidence=confidence.quantize(_CONFIDENCE_STEP, rounding=ROUND_FLOOR),
    )
