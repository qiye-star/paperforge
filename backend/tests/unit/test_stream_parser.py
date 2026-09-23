from typing import Any

import pytest

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.ingestion.stream_parser import (
    DoneRecord,
    ExtractionStreamParser,
    MetaRecord,
    QuestionRecord,
)

_META = ('{"event":"meta","questionCount":2,'
         '"sections":[{"ordinal":0,"label":"英语部分"}]}')
_Q1 = ('{"event":"question","question":{"sectionLabel":"英语部分","number":"1",'
       '"stem":"集合 {1,2} 有几个元素"}}')
_Q2 = '{"event":"question","question":{"sectionLabel":"英语部分","number":"2","stem":"x"}}'
_DONE = '{"event":"done"}'

def _drain(chunks: list[str]) -> list[Any]:
    parser, out = ExtractionStreamParser(), []
    for chunk in chunks:
        out.extend(parser.push(chunk))
    out.extend(parser.finish())
    return out

def test_ndjson_input() -> None:
    records = _drain(["\n".join([_META, _Q1, _Q2, _DONE])])
    assert [type(r) for r in records] == [MetaRecord, QuestionRecord, QuestionRecord, DoneRecord]
    assert records[0].question_count == 2
    assert records[0].sections[0].label == "英语部分"

def test_seven_character_slices_and_braces_inside_strings() -> None:
    body = "\n".join([_META, _Q1, _Q2, _DONE])
    records = _drain([body[i:i + 7] for i in range(0, len(body), 7)])
    assert len(records) == 4
    assert records[1].question["stem"] == "集合 {1,2} 有几个元素"   # 串内花括号不能改变深度

def test_pretty_printed_input() -> None:
    import json
    pretty = "\n".join(json.dumps(json.loads(x), ensure_ascii=False, indent=2)
                       for x in (_META, _Q1, _Q2, _DONE))
    assert len(_drain([pretty])) == 4

def test_unescaped_latex_backslash_is_repaired() -> None:
    # brief 原文这里用的是 \frac，但 'f' 本身就是合法的 JSON 短转义字符（\f = form feed），
    # 导致 json.loads(raw) 第一次就成功解析、不会抛异常，修复分支根本不会被触发（实测：
    # '$\frac{1}{2}$' 被解析成 '$\x0crac{1}{2}$'；repaired 字符串与 raw 完全相同，因为
    # _LONE_BACKSLASH 的排除集合 "\\/bfnrtu" 本就包含 'f'）。旧 TS 正则是同一个字符集，
    # 这是移植前就存在于旧实现里的限制，不是这次移植引入的 bug。要让修复路径真正被
    # 触发，LaTeX 命令的首字母不能落在 b/f/n/r/t/u 这几个转义触发字符上，因此把 \frac
    # 换成 \alpha —— 详见 task-5-report.md 的 "Design decisions" 一节。
    raw = r'{"event":"question","question":{"sectionLabel":"数学","number":"1","stem":"$\alpha{1}{2}$"}}'
    records = _drain([_META, raw, _Q2, _DONE])
    assert records[1].question["stem"] == r"$\alpha{1}{2}$"

def test_code_fences_are_stripped() -> None:
    assert len(_drain(["```json\n", _META, "\n", _Q1, "\n", _Q2, "\n", _DONE, "\n```"])) == 4

def test_meta_must_declare_at_least_one_question() -> None:
    with pytest.raises(ExtractionProtocolError):
        _drain(['{"event":"meta","questionCount":0,"sections":[{"ordinal":0,"label":"x"}]}'])

def test_meta_must_declare_at_least_one_section() -> None:
    with pytest.raises(ExtractionProtocolError):
        _drain(['{"event":"meta","questionCount":2,"sections":[]}'])

def test_unknown_event_and_truncated_object_and_residue_all_raise() -> None:
    with pytest.raises(ExtractionProtocolError):
        _drain(['{"event":"nope"}'])
    with pytest.raises(ExtractionProtocolError):
        _drain([_META, '{"event":"question","question":{'])      # 半截对象
    with pytest.raises(ExtractionProtocolError):
        _drain([_META, _Q1, _Q2, _DONE, "剩下一些不是 JSON 的话"])
