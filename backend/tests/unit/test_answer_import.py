"""``jianti_domains.ingestion.answer_import`` 的单元测试。

每条断言指向 brief（``.superpowers/sdd/10-任务清单/task-5b-brief.md``）「行为」一节里的某一项；
没有构造不出来的用例，也没有只走过场的断言。关注点 → 测试的映射：

- 提示词从旧 route 移植、只加 ``section``：``test_system_prompt_ports_the_old_lines`` /
  ``test_system_prompt_asks_for_section``
- 用户文本带题号/节名/题干、标明页码：``test_user_text_*``
- 解析器三种畸形输入健壮（brief 明文要求）：``test_parse_*``
- 置信度口径与 T5A 冻结模块一致：``test_confidence_matches_matching_module``
- 按页累积、重发幂等（替换而非追加）：``test_merge_batch_replaces_*`` /
  ``test_merge_batch_keeps_other_pages`` / ``test_json_round_trip_is_stable``
- 人工绑定（硬伤 #5）：``test_bind_*`` / ``test_assemble_*``
- 跨页同题的多条命中按题合并：``test_merge_matches_by_question_*``
- 没有绑定时与裸 ``match_answers`` 逐字相同（防止两份四类分区规则漂移）：
  ``test_assemble_without_binds_is_identical_to_match_answers``

规格 §2.6 的五个硬伤里，本模块负责的是 #2（按节匹配——``section`` 字段的来源）与 #5（未匹配
题号交人工绑定），以及 #1/#3 所需的累积与写入前快照。写入决策本身（``decide_answer_write``）
是 T5A 的，不在本文件。
"""

from __future__ import annotations

import json
from typing import cast
from uuid import UUID, uuid4

import pytest

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.enums import QuestionStatus
from jianti_domains.ingestion.answer_import import (
    ANSWER_IMPORT_SYSTEM_PROMPT,
    AnswerImportAccumulation,
    AnswerImportTarget,
    assemble_answer_import_matches,
    build_answer_import_user_text,
    find_extracted,
    from_json,
    merge_batch,
    merge_matches_by_question,
    parse_answer_import_response,
    strip_empty_answers,
    to_json,
    with_bind,
)
from jianti_domains.ingestion.answer_matching import (
    AnswerMatch,
    ExtractedAnswer,
    TargetQuestion,
    match_answers,
)


def _target(
    number: str,
    *,
    section_id: UUID,
    answer: str = "",
    status: QuestionStatus = QuestionStatus.PENDING,
) -> TargetQuestion:
    return TargetQuestion(
        question_id=uuid4(),
        section_id=section_id,
        number=number,
        answer=answer,
        status=status,
    )


def _extracted(
    number: str,
    *,
    answer: str = "答案",
    analysis: str = "",
    confidence: object = 0.9,
    section: str | None = None,
) -> ExtractedAnswer:
    return ExtractedAnswer(
        number=number,
        answer=answer,
        analysis=analysis,
        confidence=cast("float", confidence),
        section=section,
    )


def _response_json(**fields: object) -> str:
    """造一段模型会返回的 JSON——把非法 confidence（``NaN``/``null``/``"高"``）也塞得进去。"""
    return json.dumps(fields, ensure_ascii=False)


# --------------------------------------------------------------------------------------
# 提示词
# --------------------------------------------------------------------------------------


def test_system_prompt_ports_the_old_lines() -> None:
    """旧 route 的五句系统提示词逐句在位（移植而非重写——语义是验收的一部分）。"""
    for line in (
        "你是答案页匹配专家。只读取图片中明确可见的答案和解析，并匹配到给定题号。",
        "不得创造题号；没有明确答案的题不要输出。若页面重复出现同题，合并更完整的答案和解析。",
        "answer 与 analysis 必须逐字、逐符号按原文顺序转录",
        "数学表达式转为用单个 $ 包裹的 LaTeX。只返回严格 JSON。",
    ):
        assert line in ANSWER_IMPORT_SYSTEM_PROMPT


def test_system_prompt_asks_for_section() -> None:
    """新增的那一处：节标题要求 + 格式示例里的 ``section`` 字段（旧版没有它）。"""
    assert "section" in ANSWER_IMPORT_SYSTEM_PROMPT
    assert '"section"' in ANSWER_IMPORT_SYSTEM_PROMPT  # 格式示例里带上了这个键
    assert "不要凭猜测填写" in ANSWER_IMPORT_SYSTEM_PROMPT  # 看不到就 null，不许编


def test_user_text_carries_targets_pages_and_source_name() -> None:
    text = build_answer_import_user_text(
        source_name="2024 数学答案卷",
        page_numbers=[3, 4],
        targets=[
            AnswerImportTarget(number="1", stem="求 x 的值", section_label="选择题"),
            AnswerImportTarget(number="2", stem="证明", section_label="解答题"),
        ],
    )
    assert "2024 数学答案卷" in text
    assert "第 3、4 页" in text
    assert '"number":"1"' in text
    assert '"sectionLabel":"选择题"' in text
    assert '"stem":"求 x 的值"' in text


def test_user_text_truncates_long_stem() -> None:
    """题干只带前 180 字符——它是上下文提示，不是要求模型改写题干（旧实现同样截断）。"""
    text = build_answer_import_user_text(
        source_name="答案",
        page_numbers=[1],
        targets=[AnswerImportTarget(number="1", stem="x" * 500, section_label="")],
    )
    assert '"stem":"' + "x" * 180 + '"' in text
    assert "x" * 181 not in text


# --------------------------------------------------------------------------------------
# 解析器 — 三种畸形输入
# --------------------------------------------------------------------------------------


def test_parse_plain_json() -> None:
    answers = parse_answer_import_response(
        _response_json(
            matches=[
                {
                    "number": "1",
                    "section": "第一部分 选择题",
                    "answer": "A",
                    "analysis": "由定义得",
                    "confidence": 0.96,
                }
            ],
            unmatchedNotes=["看不懂"],
        )
    )
    assert len(answers) == 1
    assert answers[0].number == "1"
    assert answers[0].answer == "A"
    assert answers[0].analysis == "由定义得"
    assert answers[0].confidence == 0.96
    assert answers[0].section == "第一部分 选择题"


def test_parse_code_fenced_json() -> None:
    """代码块包裹（模型最常见的偏离之一）→ 剥围栏后照常解析。"""
    body = _response_json(matches=[{"number": "2", "answer": "B", "confidence": 0.9}])
    answers = parse_answer_import_response(f"```json\n{body}\n```")
    assert [answer.number for answer in answers] == ["2"]
    assert answers[0].answer == "B"


def test_parse_code_fenced_without_language_tag() -> None:
    body = _response_json(matches=[{"number": "3", "answer": "C"}])
    answers = parse_answer_import_response(f"```\n{body}\n```")
    assert [answer.number for answer in answers] == ["3"]


def test_parse_survives_latex_lone_backslashes() -> None:
    """LaTeX 原样回传（``\\sqrt`` / ``\\leq`` 在 JSON 里是非法转义）——补一次孤立反斜杠后必须解出来。

    这里手写字符串而**不是** ``json.dumps``：后者会把反斜杠正确转义，就测不到这条路径了。
    """
    content = (
        '{"matches":[{"number":"1","answer":"$\\sqrt{2}$","analysis":"$a\\leq b$",'
        '"confidence":0.9}]}'
    )
    answers = parse_answer_import_response(content)
    assert answers[0].answer == r"$\sqrt{2}$"
    assert answers[0].analysis == r"$a\leq b$"


def test_parse_recovers_the_whole_payload_when_any_escape_is_illegal() -> None:
    """只要载荷里有**一个**非法转义，整条字符串的孤立反斜杠都会被一起补上——包括那些本来
    「碰巧是合法转义」的（``\\frac`` 的 ``\\f``）。

    这是移植过来的解码策略的实用性质：数学答案里 ``\\sqrt``/``\\leq``/``\\alpha`` 之流几乎必然
    出现，所以真实载荷基本总能走到这条恢复路径。
    """
    content = (
        '{"matches":[{"number":"1","answer":"$\\frac{1}{2}$ 与 $\\sqrt{2}$",'
        '"confidence":0.9}]}'
    )
    answers = parse_answer_import_response(content)
    assert answers[0].answer == r"$\frac{1}{2}$ 与 $\sqrt{2}$"


def test_parse_lone_backslash_spelling_a_valid_escape_is_ambiguous() -> None:
    """**已知限制（从旧实现原样移植）**：载荷里唯一的孤立反斜杠若正好拼出一个 JSON 合法转义，
    它会被 ``json.loads`` 当转义解掉，解析结果静默损坏——``\\frac`` 变成换页符 + ``rac``、
    ``\\theta`` 变成制表符 + ``heta``。

    这不是本模块引入的缺陷（旧 ``parseJsonContent`` 同样是先 ``JSON.parse``、失败才补反斜杠），
    而且在 JSON 层面**无从判别**：模型若真想要一个换页符，写出来的也是同一个 ``\\f``。这条测试
    把行为钉成"有意如此"而非偶然，并把限制写进文档；要修就得换一套解码策略（例如无条件优先
    补反斜杠），那会把合法序列化出来的换行 ``\\n`` 反而变成两个字面字符——是另一种静默损坏，
    不在本任务的授权范围内。
    """
    answers = parse_answer_import_response(
        '{"matches":[{"number":"1","answer":"$\\frac{1}{2}$","confidence":0.9}]}'
    )
    assert answers[0].answer == "$\x0crac{1}{2}$"  # 换页符，不是反斜杠 + f


def test_parse_does_not_break_valid_escapes() -> None:
    """合法转义（``\\n`` 与 ``\\"``）不受那条补丁影响：反斜杠后跟 ``"``/``\\`` 时不动它。"""
    content = '{"matches":[{"number":"1","answer":"第一行\\n说 \\"你好\\"","confidence":0.9}]}'
    answers = parse_answer_import_response(content)
    assert answers[0].answer == '第一行\n说 "你好"'


@pytest.mark.parametrize("raw", [None, "高", "", "abc", [], {}, True])
def test_parse_coerces_non_numeric_confidence(raw: object) -> None:
    """非数字 confidence 一律进 ``[0, 1]`` 内的确定值，绝不抛异常、绝不渗出 ``NaN``。"""
    answers = parse_answer_import_response(
        _response_json(matches=[{"number": "1", "answer": "A", "confidence": raw}])
    )
    assert 0.0 <= answers[0].confidence <= 1.0
    if raw is True:
        assert answers[0].confidence == 1.0
    else:
        assert answers[0].confidence == 0.0


def test_parse_missing_matches_key_is_empty() -> None:
    """``matches`` 缺失是**合法**结果（这批真没抽到答案），不是协议错误。"""
    assert parse_answer_import_response('{"unmatchedNotes":["什么都没有"]}') == ()


def test_parse_empty_matches_is_empty() -> None:
    assert parse_answer_import_response('{"matches":[]}') == ()


def test_parse_matches_not_a_list_raises() -> None:
    with pytest.raises(ExtractionProtocolError):
        parse_answer_import_response('{"matches":{"1":"A"}}')


@pytest.mark.parametrize("content", ["", "   ", "not json at all", "[1,2,3]", '"a string"', "42"])
def test_parse_unusable_payload_raises_protocol_error(content: str) -> None:
    """不是 JSON / 顶层不是对象 → ``extraction_protocol_error``（不新造错误码）。"""
    with pytest.raises(ExtractionProtocolError):
        parse_answer_import_response(content)


def test_parse_skips_non_object_entries_and_blank_section() -> None:
    """``matches`` 里不是对象的条目跳过；节名为空白 → ``section`` 归一成 ``None``。"""
    answers = parse_answer_import_response(
        '{"matches":["oops", 7, {"number":"1","answer":"A","section":"   ","confidence":0.9}]}'
    )
    assert len(answers) == 1
    assert answers[0].section is None


def test_parse_missing_fields_become_empty_strings() -> None:
    """字段缺失/``null`` 一律按空串，不是字面 ``"None"``。"""
    answers = parse_answer_import_response('{"matches":[{"number":null,"answer":null}]}')
    assert answers[0].number == ""
    assert answers[0].answer == ""
    assert answers[0].analysis == ""
    assert answers[0].confidence == 0.0


# --------------------------------------------------------------------------------------
# 置信度口径与 T5A 冻结模块一致
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw",
    [0.0, 0.5, 1.0, 2.0, -0.2, float("inf"), float("-inf"), float("nan"), None, "abc", "", "0.5", True],
)
def test_confidence_matches_matching_module(raw: object) -> None:
    """解析器的 clamp 与 ``answer_matching._clamp_confidence``（规则 6）逐值一致。

    这条是两份实现（解析器 / 匹配层各有一份）不漂移的守卫：任何一边改了 ``NaN`` 或字符串
    分支而另一边没跟上，这里就会红。
    """
    parsed = parse_answer_import_response(
        _response_json(matches=[{"number": "1", "answer": "A", "confidence": raw}])
    )
    question = _target("1", section_id=uuid4())
    via_matching = match_answers(
        questions=[question],
        extracted=[_extracted("1", answer="A", confidence=raw)],
    ).matches[0].confidence
    assert parsed[0].confidence == via_matching


# --------------------------------------------------------------------------------------
# 按页累积与重发幂等
# --------------------------------------------------------------------------------------


def test_merge_batch_replaces_the_same_page_instead_of_appending() -> None:
    """同一页重发 → 整页替换（幂等的全部机制），不是追加。"""
    first = merge_batch(
        accumulation=AnswerImportAccumulation(), page_number=3, answers=[_extracted("1", answer="旧")]
    )
    merged = merge_batch(accumulation=first, page_number=3, answers=[_extracted("1", answer="新")])
    assert len(merged.pages[3]) == 1
    assert merged.pages[3][0].answer == "新"

    # 「只发一次新结果」与「先发旧的再发新的」得到逐字节相同的累积。
    once = merge_batch(
        accumulation=AnswerImportAccumulation(), page_number=3, answers=[_extracted("1", answer="新")]
    )
    assert to_json(merged) == to_json(once)


def test_merge_batch_keeps_other_pages() -> None:
    pages_3 = merge_batch(
        accumulation=AnswerImportAccumulation(), page_number=3, answers=[_extracted("1")]
    )
    pages_4 = merge_batch(accumulation=pages_3, page_number=4, answers=[_extracted("2")])
    assert sorted(pages_4.pages) == [3, 4]
    assert [answer.number for answer in pages_4.flattened] == ["1", "2"]  # 按页号升序展平


def test_json_round_trip_is_stable() -> None:
    accumulation = merge_batch(
        accumulation=AnswerImportAccumulation(),
        page_number=4,
        answers=[_extracted("2", answer="B", analysis="解析", confidence=0.5, section="解答题")],
    )
    accumulation = merge_batch(
        accumulation=accumulation, page_number=3, answers=[_extracted("1", answer="A")]
    )
    accumulation = with_bind(accumulation=accumulation, number="9", question_id=uuid4())

    payload = to_json(accumulation)
    assert payload["pages"].keys() == {"3", "4"}  # 键序固定（页号升序）
    restored = from_json(payload)
    assert to_json(restored) == payload  # 二次序列化逐字节相同
    assert restored.pages[4][0].section == "解答题"
    assert restored.pages[4][0].confidence == 0.5
    assert restored.binds == accumulation.binds


def test_from_json_is_lenient_about_broken_payloads() -> None:
    """``result_json`` 被外部改坏时当作"没有那一项"，绝不抛异常（否则整条导入永久 500）。"""
    assert from_json(None) == AnswerImportAccumulation()
    assert from_json({}) == AnswerImportAccumulation()
    assert from_json({"pages": "nope"}).pages == {}
    # 坏页号 / 坏条目 / 坏 uuid 逐项忽略，好的那项留下。
    restored = from_json(
        {
            "pages": {"x": [{"number": "1"}], "3": ["oops", {"number": "1", "answer": "A"}]},
            "binds": {"9": "not-a-uuid", "8": str(uuid4())},
        }
    )
    assert list(restored.pages) == [3]
    assert restored.pages[3][0].answer == "A"
    assert list(restored.binds) == ["8"]


def test_strip_empty_answers_drops_records_with_nothing_to_write() -> None:
    kept = strip_empty_answers(
        [
            _extracted("1", answer="", analysis=""),  # 双空 → 丢
            _extracted("2", answer="", analysis="   "),  # 纯空白解析也丢
            _extracted("3", answer="", analysis="只带回解析"),  # 有解析 → 留
            _extracted("4", answer="A"),  # 有答案 → 留
        ]
    )
    assert [answer.number for answer in kept] == ["3", "4"]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("1", "1"),  # 原样精确
        (" 1 ", "1"),  # 去空白后精确
        ("01", "1"),  # 原样匹配不上 → 归一化后命中
        ("０１", "1"),  # 全角 → 归一化命中
    ],
)
def test_find_extracted_matches_raw_then_normalized(raw: str, expected: str) -> None:
    accumulation = AnswerImportAccumulation(pages={3: (_extracted("1", answer="A"),)})
    found = find_extracted(accumulation, raw)
    assert found is not None
    assert found.number == expected and found.answer == "A"


def test_find_extracted_returns_none_when_absent() -> None:
    accumulation = AnswerImportAccumulation(pages={3: (_extracted("1"),)})
    assert find_extracted(accumulation, "9") is None


# --------------------------------------------------------------------------------------
# 四类分区（含人工绑定）— 硬伤 #5
# --------------------------------------------------------------------------------------


def _four_partition_scenario() -> tuple[list[TargetQuestion], AnswerImportAccumulation]:
    """一个四类分区同时非空、且存在"跨节同号未匹配"的场景，供下面几条复用。"""
    math, english = uuid4(), uuid4()
    questions = [
        _target("1", section_id=math, answer=""),  # 会被命中，低置信
        _target("2", section_id=math, answer=""),  # 无抽取 → 仍缺
        _target("5", section_id=math, answer=""),  # 跨节同号 → unknown，待人工绑定
        _target("5", section_id=english, answer=""),
    ]
    accumulation = AnswerImportAccumulation(
        pages={3: (_extracted("1", confidence=0.5), _extracted("5", answer="B 卷的答案", confidence=0.9))}
    )
    return questions, accumulation


def test_assemble_without_binds_is_identical_to_match_answers() -> None:
    """没有绑定时逐字等于 ``match_answers`` 的输出——两份四类分区实现不漂移的守卫。"""
    questions, accumulation = _four_partition_scenario()
    section_keys = {
        question.section_id: [f"节{index}"] for index, question in enumerate(questions)
    }
    raw = match_answers(
        questions=questions, extracted=accumulation.flattened, section_keys=section_keys
    )
    assembled = assemble_answer_import_matches(
        questions=questions, section_keys=section_keys, accumulation=accumulation
    )
    assert assembled.matches == raw.matches
    assert assembled.low_confidence_numbers == raw.low_confidence_numbers
    assert assembled.unknown_numbers == raw.unknown_numbers
    assert assembled.missing_numbers == raw.missing_numbers
    # 场景本身要覆盖到四类（否则这条守卫是空转的）。
    assert raw.matches and raw.low_confidence_numbers and raw.unknown_numbers and raw.missing_numbers


def test_bind_removes_the_number_from_unknown_and_lands_on_the_target() -> None:
    """硬伤 #5：绑定后该题号从 ``unknownNumbers`` 消失，答案落到**指定**的那道题。"""
    questions, accumulation = _four_partition_scenario()
    before = assemble_answer_import_matches(
        questions=questions, section_keys=None, accumulation=accumulation
    )
    assert before.unknown_numbers == ("5",)
    target = next(q for q in questions if q.number == "5" and q.section_id == questions[-1].section_id)

    bound = with_bind(
        accumulation=accumulation, number="5", question_id=target.question_id
    )
    after = assemble_answer_import_matches(
        questions=questions, section_keys=None, accumulation=bound
    )
    assert after.unknown_numbers == ()  # 少一项（brief 的字面要求）
    landed = [match for match in after.matches if match.question_id == target.question_id]
    assert len(landed) == 1
    assert landed[0].answer_text == "B 卷的答案"
    assert landed[0].section_id == target.section_id
    assert landed[0].number == target.number


def test_bind_can_point_at_a_different_number_than_the_extracted_one() -> None:
    """绑定是教师的显式指派，不受"归一化题号相等"约束——题号可以完全对不上。"""
    section = uuid4()
    question = _target("7", section_id=section, answer="")
    accumulation = AnswerImportAccumulation(pages={1: (_extracted("9", answer="答案", confidence=0.9),)})
    bound = with_bind(accumulation=accumulation, number="9", question_id=question.question_id)
    result = assemble_answer_import_matches(
        questions=[question], section_keys=None, accumulation=bound
    )
    assert [match.question_id for match in result.matches] == [question.question_id]
    assert result.matches[0].answer_text == "答案"
    assert result.missing_numbers == ()  # 绑定的答案文本非空 → 不再算缺答案


def test_bind_overrides_a_match_on_the_same_question() -> None:
    """同一道题既被模型命中又被绑定 → 以绑定为准（教师显式操作优先）。"""
    section = uuid4()
    question = _target("1", section_id=section, answer="")
    accumulation = AnswerImportAccumulation(
        pages={1: (_extracted("1", answer="模型答的", confidence=0.9),)}
    )
    bound = with_bind(accumulation=accumulation, number="1", question_id=question.question_id)
    result = assemble_answer_import_matches(
        questions=[question], section_keys=None, accumulation=bound
    )
    assert len(result.matches) == 1
    assert result.matches[0].answer_text == "模型答的"


def test_bind_recomputes_low_confidence_and_missing() -> None:
    """命中有变化时，低置信与仍缺两类都从**最终**命中集重算。"""
    section = uuid4()
    blank = _target("4", section_id=section, answer="")
    accumulation = AnswerImportAccumulation(
        pages={1: (_extracted("4", answer="", analysis="只有解析", confidence=0.3),)}
    )
    before = assemble_answer_import_matches(
        questions=[blank], section_keys=None, accumulation=accumulation
    )
    assert before.low_confidence_numbers == ("4",)
    assert before.missing_numbers == ("4",)  # 只带解析 → 仍缺答案

    bound = with_bind(accumulation=accumulation, number="4", question_id=blank.question_id)
    after = assemble_answer_import_matches(
        questions=[blank], section_keys=None, accumulation=bound
    )
    assert after.low_confidence_numbers == ("4",)  # 绑定不改变置信度
    assert after.missing_numbers == ("4",)  # 绑定的答案文本仍为空 → 仍缺


def test_bind_to_a_question_without_extracted_answer_only_clears_unknown() -> None:
    """累积里没有该题号的答案（纵深防御路径）→ 只把题号从 unknown 划掉，不伪造一条命中。"""
    section = uuid4()
    question = _target("6", section_id=section, answer="")
    accumulation = AnswerImportAccumulation(
        pages={1: (_extracted("9", answer="答案"),)}, binds={"6": question.question_id}
    )
    result = assemble_answer_import_matches(
        questions=[question], section_keys=None, accumulation=accumulation
    )
    assert result.matches == ()
    assert result.unknown_numbers == ("9",)  # 别的未匹配项不受影响
    assert result.missing_numbers == ("6",)


def test_with_bind_replaces_a_previous_binding_for_the_same_number() -> None:
    first, second = uuid4(), uuid4()
    accumulation = with_bind(
        accumulation=AnswerImportAccumulation(), number="5", question_id=first
    )
    rebound = with_bind(accumulation=accumulation, number="5", question_id=second)
    assert rebound.binds == {"5": second}


def test_bind_keeps_other_pages_and_binds_intact() -> None:
    """绑定不改动累积的页记录——它只是叠在匹配结果上的一次后处理。"""
    section = uuid4()
    question = _target("1", section_id=section, answer="")
    accumulation = AnswerImportAccumulation(pages={2: (_extracted("1", answer="A"),)})
    bound = with_bind(accumulation=accumulation, number="1", question_id=question.question_id)
    assert bound.pages == accumulation.pages
    assert to_json(bound)["binds"] == {"1": str(question.question_id)}


# --------------------------------------------------------------------------------------
# 跨页同题的多条命中按题合并 — merge_matches_by_question
# --------------------------------------------------------------------------------------


def _match(
    question_id: UUID,
    *,
    number: str = "1",
    answer: str = "",
    analysis: str = "",
    confidence: float = 0.9,
    section_id: UUID | None = None,
) -> AnswerMatch:
    return AnswerMatch(
        section_id=section_id if section_id is not None else uuid4(),
        number=number,
        question_id=question_id,
        confidence=confidence,
        answer_text=answer,
        analysis_text=analysis,
    )


def test_merge_matches_by_question_of_nothing_is_nothing() -> None:
    assert merge_matches_by_question([]) == ()


def test_merge_matches_by_question_leaves_a_single_match_untouched() -> None:
    """单条命中恒等——端点在写库与组装响应两处无脑调它，不需要先判断有没有重复。"""
    only = _match(uuid4(), number="7", answer="A", analysis="解析", confidence=0.6)
    assert merge_matches_by_question([only]) == (only,)


def test_merge_matches_by_question_keeps_the_first_appearance_order_of_each_group() -> None:
    """分组按 ``question_id``；输出保持每组首次出现的先后顺序。"""
    first, second = uuid4(), uuid4()
    merged = merge_matches_by_question(
        [
            _match(second, answer="B"),
            _match(first, answer="A"),
            _match(second, analysis="乙的解析"),
        ]
    )
    assert [match.question_id for match in merged] == [second, first]


def test_merge_matches_by_question_takes_the_base_from_the_highest_confidence() -> None:
    """``section_id``/``number``/``question_id`` 取自组内置信度最高的一条。"""
    qid = uuid4()
    low_section, high_section = uuid4(), uuid4()
    merged = merge_matches_by_question(
        [
            _match(qid, number="9", answer="低", confidence=0.3, section_id=low_section),
            _match(qid, number="1", answer="高", confidence=0.9, section_id=high_section),
        ]
    )
    assert len(merged) == 1
    assert (merged[0].section_id, merged[0].number, merged[0].question_id) == (
        high_section,
        "1",
        qid,
    )
    assert merged[0].confidence == 0.9


def test_merge_matches_by_question_breaks_confidence_ties_by_input_order() -> None:
    """置信度同分 → base 取输入顺序里靠前的那条，``answer_text`` 也先看它。"""
    qid = uuid4()
    first_section, second_section = uuid4(), uuid4()
    merged = merge_matches_by_question(
        [
            _match(qid, number="2", answer="先", confidence=0.9, section_id=first_section),
            _match(qid, number="3", answer="后", confidence=0.9, section_id=second_section),
        ]
    )
    assert (merged[0].number, merged[0].section_id) == ("2", first_section)
    assert merged[0].answer_text == "先"


def test_merge_matches_by_question_combines_answer_and_analysis_across_records() -> None:
    """核心场景：A 页给答案、B 页给解析 → 合并后一条命中同时带两者。"""
    qid = uuid4()
    merged = merge_matches_by_question(
        [
            _match(qid, answer="A", confidence=0.9),
            _match(qid, analysis="详细解析", confidence=0.5),
        ]
    )
    assert len(merged) == 1
    assert merged[0].answer_text == "A"
    assert merged[0].analysis_text == "详细解析"
    # 置信度取组内最大值。
    assert merged[0].confidence == 0.9


def test_merge_matches_by_question_is_independent_of_record_order() -> None:
    """两条记录换个先后，合并结果逐字段相同——页序不影响写出什么。"""
    qid = uuid4()
    section = uuid4()
    answer_record = _match(qid, answer="A", confidence=0.9, section_id=section)
    analysis_record = _match(qid, analysis="解析", confidence=0.5, section_id=section)
    assert merge_matches_by_question([answer_record, analysis_record]) == merge_matches_by_question(
        [analysis_record, answer_record]
    )


def test_merge_matches_by_question_prefers_the_more_confident_non_blank_text() -> None:
    """同一字段两条都非空 → 取置信度更高的那条（不是输入顺序）。"""
    qid = uuid4()
    merged = merge_matches_by_question(
        [
            _match(qid, answer="低置信答案", confidence=0.2),
            _match(qid, answer="高置信答案", confidence=0.95),
        ]
    )
    assert merged[0].answer_text == "高置信答案"


def test_merge_matches_by_question_skips_blank_texts_and_defaults_to_empty() -> None:
    """纯空白视同空——全组都空时字段是 ``""`` 而不是空白原样。"""
    qid = uuid4()
    merged = merge_matches_by_question(
        [
            _match(qid, answer="   ", analysis="", confidence=0.9),
            _match(qid, answer="", analysis="\t", confidence=0.4),
        ]
    )
    assert merged[0].answer_text == ""
    assert merged[0].analysis_text == ""

