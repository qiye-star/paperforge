"""``jianti_domains.ingestion.schema`` 值对象的测试工厂。

``ParsedQuestion``/``ParseResult`` 的字段全部没有默认值（见 ``schema.py`` 模块
docstring）——每个测试如果都要手写完整的十几个字段才能构造一道题，会让每条用例的
"关心什么"淹没在样板代码里。这两个工厂把"默认是一道最小合法单选题"这个决定收在一处；
后续任务（T6/T8）直接 import 复用，不要在别的测试文件里重新发明一套默认值。
"""

from __future__ import annotations

from typing import Any

from jianti_domains.enums import QuestionType
from jianti_domains.ingestion.schema import ParsedOption, ParsedQuestion, ParsedSection

#: parsed_question() 的默认值——一道最小合法单选题：有节、有题号、有题干、有两个文字
#: 选项、有答案、有解析、没有分值、在第 1 页、没有配图、没有标签、confidence 拉满、
#: answer_source 留空（视觉路径的默认状态，见 schema.py 的说明）。
_DEFAULT_QUESTION: dict[str, Any] = {
    "section_label": "第一部分",
    "number": "1",
    "type": QuestionType.SINGLE,
    "stem": "示例题干",
    "options": (
        ParsedOption(key="A", content="选项A"),
        ParsedOption(key="B", content="选项B"),
    ),
    "answer": "A",
    "analysis": "示例解析",
    "score": None,
    "page_number": 1,
    "source_pages": (1,),
    "images": (),
    "tags": (),
    "confidence": 1.0,
    "answer_source": None,
}


def parsed_question(**overrides: Any) -> ParsedQuestion:
    """默认是一道最小合法单选题；测试只覆盖自己关心的字段。"""
    fields = {**_DEFAULT_QUESTION, **overrides}
    return ParsedQuestion(**fields)


def parsed_section(
    ordinal: int,
    label: str,
    *,
    subject: str | None = None,
    is_question_section: bool = True,
) -> ParsedSection:
    return ParsedSection(
        ordinal=ordinal,
        label=label,
        subject=subject,
        is_question_section=is_question_section,
    )
