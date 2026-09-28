"""模型 JSON 输出的容错解析：去代码围栏、解析顶层对象、字段有界文本。

docs/plan/13 R4：从 ``jianti_domains.bank.variation_rules`` 上提到顶层——变式（11）与自动给分（13）两条
模型链路都要「容忍围栏与杂字、只认顶层对象、字段长度有界且不含无效字符」，而 domain-isolation 契约不许
``teaching`` import ``bank``。``bank.variation_rules`` 原处回导出（``_strip_fence``/``_parse_json_object``/
``bounded_text``），它自己的错误类型 ``VariationRuleError`` 留在 ``bank``——这里的函数一律用返回值表达
「无效」（``None``），由各领域决定抛自己的类型化异常（变式抛 ``VariationRuleError``，批改抛
``GradingOutputInvalidError``）。

模型网关在 400 时会去掉 ``response_format`` 重试一次（docs/plan/13 事实 8）——模型未必守 JSON 模式，
解析必须容忍 ```json 围栏。
"""

from __future__ import annotations

import json
import re
from typing import Any

#: 孤立代理项（不成对的 U+D800–U+DFFF）：``json.loads`` 能解出 ``"\\ud800"`` 这样的值，但 UTF-8 无法编码
#: 它们，放过关会在落库时才崩溃。与空字节一样当无效字符处理。
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def strip_fence(content: str) -> str:
    """剥掉可能包裹 JSON 的 ```/```json 代码围栏（旧 ``lib/question-variations.ts`` 对模型输出的容错）。"""
    return re.sub(r"\s*```$", "", re.sub(r"^```(?:json)?\s*", "", content.strip(), flags=re.IGNORECASE))


def parse_json_object(content: str) -> dict[str, Any] | None:
    """去围栏后解析；解析失败或顶层不是对象都返回 ``None``。

    ``json.JSONDecodeError`` 只覆盖语法错误——数字字面量超过 4300 位（Python 整数-字符串转换的位数上限）
    抛纯 ``ValueError``，深度嵌套抛 ``RecursionError``，两者都不是 ``JSONDecodeError`` 子类，
    漏接会冒成未分类的 500 而不是一次可重试的「输出无效」。
    """
    try:
        parsed = json.loads(strip_fence(content))
    except (ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _utf16_length(value: str) -> int:
    """JS ``String.length``：UTF-16 码元数——前端 ``maxLength`` 与这里的上限是同一把尺子。

    ``surrogatepass``：孤立代理项也照样能数（由 ``bounded_text`` 另行拒绝），不在计数这一步崩溃。
    """
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def bounded_text(value: object, limit: int, *, required: bool = False) -> str | None:
    """非字符串一律视为空串；去首尾空白后返回。

    无效返回 ``None``：必填却为空、超过 ``limit``（UTF-16 码元）、含空字节、含孤立代理项。非必填的空值
    返回 ``""``——「没写」与「写坏了」是两回事，调用方据此决定是跳过还是整条判无效。
    """
    text = value.strip() if isinstance(value, str) else ""
    if (
        (required and not text)
        or _utf16_length(text) > limit
        or "\x00" in text
        or _LONE_SURROGATE.search(text)
    ):
        return None
    return text
