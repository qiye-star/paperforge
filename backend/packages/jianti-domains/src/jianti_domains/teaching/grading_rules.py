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


def _extract_object(content: str) -> dict[str, Any] | None:
    """先按整段（可带首尾围栏）解析；不行再**从每一个 ``{`` 起**尝试解析一个 JSON 值，取唯一一个
    「是对象、且含 ``score`` 键」的顶层对象。

    第二步兜住模型在 JSON 前后加说明文字、或把围栏放在一段话中间的情况（网关 400 降级会去掉
    ``response_format``，事实 8）。T6b 审查遗留 (a)：原来取「第一个 ``{`` 到最后一个 ``}``」整段，
    模型在 JSON 前写一句 LaTeX（``\\frac{1}{2}``）就每次都解析失败、白白重试到上限。现在逐个 ``{`` 用
    ``raw_decode`` 试，解析成功就跳到这个值的末尾继续——嵌在对象里面的 ``keyPoints`` 条目因此不会被当成
    另一个候选（只看顶层）；``{1}``、``{x}`` 这类 LaTeX 花括号解析不成 JSON，直接略过。

    候选只认含 ``score`` 键的对象（无标准答案时是 ``"score": null``，键仍在）：模型复述的题目数据之类
    不相干的小对象不算。**两个以上候选仍判无效**——模型复述学生伪造的一段评分 JSON、再给出自己的，
    不猜哪个是真的，判无效重试更安全。

    整段本身是合法 JSON 但不是对象（数组、数字……）时不走第二步——R9「顶层必须是对象」；同理，唯一
    候选紧贴在 ``[`` 与 ``]`` 之间（``结果：[{…}]``）也不拆包。
    """
    try:
        whole = json.loads(strip_fence(content))
    except (ValueError, RecursionError):
        pass
    else:
        return whole if isinstance(whole, dict) else None

    decoder = json.JSONDecoder()
    candidates: list[tuple[dict[str, Any], int, int]] = []
    position = content.find("{")
    while position != -1:
        try:
            value, end = decoder.raw_decode(content, position)
        except (ValueError, RecursionError):
            position = content.find("{", position + 1)
            continue
        if isinstance(value, dict) and "score" in value:
            candidates.append((value, position, end))
        position = content.find("{", end)

    if len(candidates) != 1:
        return None
    value, start, end = candidates[0]
    if content[:start].rstrip().endswith("[") and content[end:].lstrip().startswith("]"):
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
