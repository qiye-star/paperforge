"""答案卷补充导入的纯逻辑：提示词、响应解析、按页累积、人工绑定与四类分区。

与它隔壁的 ``answer_matching.py`` 的分工：那个模块是**冻结的匹配规则**（题号归一化、按节解析、
四类分区、写不写），这个模块负责它**上游**的输入（把模型返回的一段文本解成
``ExtractedAnswer``）和它**下游**的三次加工（按页累积、``merge_matches_by_question`` 把同一道
题的多条命中并成一条、人工绑定之后重算四类分区）。三个端点、SQLAlchemy、storage、模型网关
全都不在这里——它们住 ``jianti_api.routers.answer_imports``。

## 提示词的出处

``ANSWER_IMPORT_SYSTEM_PROMPT`` 逐句移植旧系统
``app/api/documents/[documentId]/answers/route.ts:65-71`` 的那 5 行系统提示词，**只加一处**
（``section`` 字段）：旧实现是"整卷一个扁平 ``Map``、按 ``String(number).trim()`` 精确相等"
的匹配（硬伤 #2），文档 10 §2.6 要求改成"按节 + 归一化题号"，所以模型必须把页面上看得到的
节标题回传，匹配层才有节维度可用。旧提示词里的 ``unmatchedNotes`` 保留在示例里（原文如此，
解析器对它宽容），但冻结的响应形状里没有这个字段，不回传给前端。

## 为什么"按页"是累积的键

``docs/plan/10-教师端-导入与审核-实施计划.md`` §1.2 与 brief 都要求同一批重发幂等。答案卷
页面天然按页边界切分（一页一份答案），所以每一页各发一次模型调用、结果各存
``{"pages": {"3": [...], "4": [...]}}`` 的一项——重发某一页时**替换**该页的记录，永不追加。
若改成"整批一次调用"，模型不会告诉我们某条答案来自哪一页，按页幂等就无从谈起。

## 人工绑定（硬伤 #5）

``bind`` 的语义是"教师把某个没匹配上的题号手动指到某一道题"。它在累积结果里记一条
``binds``（原样题号 → question id），``assemble_answer_import_matches()`` 每次都把它套在
``match_answers()`` 的输出之上：该题号从 ``unknown_numbers`` 里划掉，对应的抽取项改写进
``matches``。绑定的存在让"重算四类分区"不能再原样返回 ``match_answers()`` 的结果——因此
``low_confidence_numbers``/``missing_numbers`` 在这里各有一份**逐条复刻**的实现，并由
``tests/unit/test_answer_import.py`` 断言"没有绑定时的输出与 ``match_answers()`` 逐字相同"
来防止两份规则漂移。

## 为什么还要按题合并（``merge_matches_by_question``）

``match_answers()`` 的输出粒度是**抽取项**，不是**题目**：同一道题被两条抽取项命中时，它会
原样吐出两条 ``AnswerMatch``。生产上这是常态——模型**一页一次调用**（见 ``merge_batch()``），
一道题的答案印在前一页、解析印在后一页，于是两页各回一条同 ``question_id`` 的命中。
``assemble_answer_import_matches()`` 不能替我们合并：它是绑定的载体，且它的输出要与
``match_answers()`` 逐字等价。

两条同题命中直接交给写库路径会出两个问题：默认 ``overwrite=false`` 时第一条写完答案之后，
写库门槛（``decide_answer_write`` 见现有答案非空）就把第二条连解析一起挡掉；``overwrite=true``
时结果又取决于页序。所以端点在**写库前**与**回前端前**各调一次
``merge_matches_by_question()``，保证"一道题一条命中、字段按各记录里最可信的那条取"。

提示词里那句「若页面重复出现同题，合并更完整的答案和解析」是对**模型**的要求；这一层是
服务端对模型没做到时的兜底，两者不冲突。
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final
from uuid import UUID

from jianti_core.errors import ExtractionProtocolError
from jianti_domains.ingestion.answer_matching import (
    LOW_CONFIDENCE_THRESHOLD,
    AnswerMatch,
    AnswerMatchResult,
    ExtractedAnswer,
    TargetQuestion,
    match_answers,
    normalize_answer_number,
)

#: 单批最多接受多少页。规格写的是"每批 4 页"，这里放宽到 20 是给前端的重试/合并留余量；
#: 它同时是一条**成本护栏**——每一页都是一次独立的视觉模型调用，没有上限的
#: ``pageNumbers`` 就是一个能被单个请求触发的账单放大器。
MAX_BATCH_PAGES: Final[int] = 20

#: 提示词里每道目标题只带题干的前 N 个字符——题干是给模型的**上下文提示**（帮助它判断
#: 这一条答案属于哪道题），不是要求模型改写题干。旧实现 ``route.ts:72`` 写死 180。
_PROMPT_STEM_CHARS: Final[int] = 180

#: 包裹整段 JSON 的 Markdown 代码围栏（`` ```json `` / ``` `` ``` ``）——模型最常见的
#: 一种"我还是给你包了一层"的偏离。
_FENCE_RE: Final = re.compile(r"^\s*```[a-zA-Z]*\s*\n?(?P<body>.*?)\n?\s*```\s*$", re.DOTALL)

#: 只补"孤立反斜杠"——一个反斜杠后面跟着 ``"`` 或 ``\`` 时它是合法的 JSON 转义，不能动；
#: 其余（典型的 LaTeX ``\sqrt`` / ``\leq``）在 JSON 里非法，把它双写成 ``\\``。
#: 与旧实现 ``parseJsonContent`` 的 ``replace(/(?<!\\)\\(?!["\\])/g, "\\\\")`` 同一条规则。
#:
#: 作用域是**整条字符串、全有或全无**：只要载荷里出现一个非法转义，整个 JSON 解析就会失败，
#: 于是全部孤立反斜杠一起被补上——包括那些碰巧拼出合法转义的（``\frac`` 的 ``\f``）。
#: 反过来，若载荷里唯一的孤立反斜杠全都碰巧是合法转义，``json.loads`` 会**直接成功**并把它们
#: 解成控制字符（``\frac`` → 换页符 + ``rac``），本模块无从察觉。这是从旧实现继承的已知限制，
#: 在 JSON 层面不可判别（模型真想要换页符时写的也是 ``\f``），由
#: ``tests/unit/test_answer_import.py::test_parse_lone_backslash_spelling_a_valid_escape_is_ambiguous``
#: 钉成有意行为。实测：``\sqrt``/``\leq``/``\alpha`` 触发恢复，``\frac``/``\theta`` 不触发。
_LONE_BACKSLASH_RE: Final = re.compile(r'(?<!\\)\\(?!["\\])')


# ── 提示词 ──────────────────────────────────────────────────────


ANSWER_IMPORT_SYSTEM_PROMPT: Final[str] = "\n".join(
    (
        # 旧 L1，未改动。
        "你是答案页匹配专家。只读取图片中明确可见的答案和解析，并匹配到给定题号。",
        # 旧 L2，未改动。
        "不得创造题号；没有明确答案的题不要输出。若页面重复出现同题，合并更完整的答案和解析。",
        # [T5B 新增] 唯一的一处新增：节维度。旧提示词整卷只有一个扁平题号空间，
        # 新匹配要求"按节 + 归一化题号"（硬伤 #2），模型必须把节标题回传。
        "如果页面上能看到这道题所属的节标题（例如「第一部分 选择题」「英语部分」），在 section "
        "字段里逐字抄录该节标题；题目清单里的 sectionLabel 是原卷的分节名，能对应上的话就原样"
        "使用它。页面上看不到节标题、也无法对应到任何一个参考分节时，section 输出 null，不要凭"
        "猜测填写。",
        # 旧 L3，未改动。
        "answer 与 analysis 必须逐字、逐符号按原文顺序转录，完整保留每个小问、推导步骤、条件、"
        "单位、标点和结论。严禁概括、改写、缩写、润色、合并步骤或用自己的话总结；看不清的部分"
        "不要猜测。",
        # 旧 L4，未改动。
        "数学表达式转为用单个 $ 包裹的 LaTeX。只返回严格 JSON。",
        # 旧 L5，格式示例里加上 section（唯一的改动）。
        '格式：{"matches":[{"number":"1","section":"第一部分 选择题","answer":"",'
        '"analysis":"","confidence":0.96}],"unmatchedNotes":["无法确认的内容"]}',
    )
)


@dataclass(frozen=True, slots=True)
class AnswerImportTarget:
    """提示词上下文里的一道目标题——``TargetQuestion`` 没有 ``stem``/节标签，而模型需要它们。

    ``stem`` 只是帮助模型把答案关联到正确题目的提示（旧实现同样只给前 180 字符），
    服务端**从不**相信模型对题干的任何回应；``section_label`` 是这道题在原卷里的分节名，
    用来给模型的 ``section`` 字段一个可对应的词表。
    """

    number: str
    stem: str
    section_label: str


def build_answer_import_user_text(
    *,
    source_name: str,
    page_numbers: Sequence[int],
    targets: Sequence[AnswerImportTarget],
) -> str:
    """跟随 ``ANSWER_IMPORT_SYSTEM_PROMPT`` 一起发给模型的用户文本。

    对照旧实现 ``route.ts:72`` 的 ``text``：``目标题目如下：{number, stem}。当前是答案文件 X
    的部分页面。``。两处扩展：① 题目清单多带一个 ``sectionLabel``（配合新加的 ``section``
    字段，见模块 docstring）；② 明确写出本批是第几页（旧实现的文案只说"部分页面"，多页批
    里模型无从分辨页码，这是按页累积之后必须补上的一条）。
    """
    context = [
        {
            "number": target.number,
            "sectionLabel": target.section_label,
            "stem": target.stem[:_PROMPT_STEM_CHARS],
        }
        for target in targets
    ]
    pages = "、".join(str(number) for number in page_numbers)
    return (
        "目标试卷的题目清单（number 是原卷题号，sectionLabel 是它所属的分节名，"
        f"stem 是题干开头几个字）：{json.dumps(context, ensure_ascii=False, separators=(',', ':'))}。"
        f"当前是答案文件《{source_name}》的第 {pages} 页。"
    )


# ── 响应解析 ────────────────────────────────────────────────────


def parse_answer_import_response(content: str) -> tuple[ExtractedAnswer, ...]:
    """把模型返回的一段文本解成 ``ExtractedAnswer`` 列表；三种畸形输入都必须活下来。

    1. **代码块包裹**：`` ```json {...} ``` `` —— 先剥围栏再解析。
    2. **反斜杠不合法的 JSON**（LaTeX 原样回传是最高频的一种）：先原样 ``json.loads``，
       失败后只把**孤立**反斜杠双写一次再试（见 ``_LONE_BACKSLASH_RE``）。
    3. **非数字 confidence**（``"高"``/``null``/``NaN``）：``_coerce_confidence`` 一律按
       ``0.0``——与 ``answer_matching`` 规则 6 同一套语义（那边负责 clamp 命中，
       这里负责在 ``ExtractedAnswer`` 落库前就把值收进 ``[0, 1]``，绑定路径直接复用这个值）。

    真正解不动的（不是 JSON、顶层不是对象、``matches`` 不是数组）抛
    ``ExtractionProtocolError``——它是网关自己的错误家族，端点会把它照原样转成 RFC7807
    （``code = "extraction_protocol_error"``），不在这里新造错误码。``matches`` 缺失或为空
    数组是**合法**结果（这次真的没抽到答案），返回空元组。

    解析器是**宽容**的：``matches`` 里不是对象的条目直接跳过，字段缺失按空串/``None`` 处理，
    未知字段忽略。
    """
    payload = _load_json_object(content)
    raw_matches = payload.get("matches")
    if raw_matches is None:
        return ()
    if not isinstance(raw_matches, list):
        raise ExtractionProtocolError("答案导入响应里的 matches 不是数组")

    answers: list[ExtractedAnswer] = []
    for raw_entry in raw_matches:
        if not isinstance(raw_entry, Mapping):
            continue
        section = _as_text(raw_entry.get("section")).strip()
        answers.append(
            ExtractedAnswer(
                number=_as_text(raw_entry.get("number")),
                answer=_as_text(raw_entry.get("answer")),
                analysis=_as_text(raw_entry.get("analysis")),
                confidence=_coerce_confidence(raw_entry.get("confidence")),
                section=section or None,
            )
        )
    return tuple(answers)


def _load_json_object(content: str) -> Mapping[str, Any]:
    """剥代码围栏 → 解析 JSON → 必须是对象；任何一步失败都抛 ``ExtractionProtocolError``。"""
    text = content.strip()
    if not text:
        raise ExtractionProtocolError("答案导入响应为空")
    fenced = _FENCE_RE.match(text)
    if fenced is not None:
        text = fenced.group("body").strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as first:
        try:
            payload = json.loads(_LONE_BACKSLASH_RE.sub(r"\\\\", text))
        except json.JSONDecodeError as second:
            raise ExtractionProtocolError(f"答案导入响应不是合法 JSON：{second.msg}") from first
    if not isinstance(payload, Mapping):
        raise ExtractionProtocolError("答案导入响应顶层不是 JSON 对象")
    return payload


def _as_text(value: object) -> str:
    """模型的字符串字段统一转 str；``None`` 与缺省都是空串（不是 ``"None"``）。"""
    return "" if value is None else str(value)


def _coerce_confidence(value: object) -> float:
    """``answer_matching._clamp_confidence`` 的同一套语义（规则 6），此处不能 import 私有名。

    字符串按 ``float()`` 解析（``"0.5"`` → 0.5、``"高"`` → 0.0）；``bool`` 是 ``int`` 的子类，
    ``True`` → 1.0；``None``/其它类型 → 0.0；``NaN`` 必须先挡掉再 clamp（``min``/``max`` 遇
    ``NaN`` 不成立，旧实现就是在这一步把 ``NaN`` 漏出去的）。两份实现的一致性由
    ``tests/unit/test_answer_import.py::test_confidence_matches_matching_module`` 钉住。
    """
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return 0.0
    elif isinstance(value, bool):
        number = float(value)
    elif isinstance(value, (int, float)):
        number = float(value)
    else:
        return 0.0
    if math.isnan(number):
        return 0.0
    return max(0.0, min(1.0, number))


# ── 按页累积 ────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AnswerImportAccumulation:
    """一次导入跨批累积的全部抽取结果（``result_json`` 的内存形状）。

    - ``pages``：页号 → 该页抽取到的答案。**替换**语义：同一页重发时整页替换，不追加。
    - ``binds``：人工绑定的原样题号 → 目标题目 id（硬伤 #5）。

    两个字段都是"只读约定"的普通 ``dict``/``Mapping``（冻结的 dataclass 挡不住内部可变，
    与 ``ports.py`` 的值对象同一个取舍）；所有"修改"都返回新的实例。
    """

    pages: Mapping[int, tuple[ExtractedAnswer, ...]] = field(default_factory=dict)
    binds: Mapping[str, UUID] = field(default_factory=dict)

    @property
    def flattened(self) -> tuple[ExtractedAnswer, ...]:
        """全部累积答案，按页号升序展平——喂给 ``match_answers`` 的那一份。

        顺序即"按页累积、页内按模型给出的顺序"，因此四类分区的顺序对同一份累积是稳定的
        （``match_answers`` 的契约就是按输入顺序输出，前端逐批累计依赖这一点）。
        """
        return tuple(
            answer for _page, answers in sorted(self.pages.items()) for answer in answers
        )


def merge_batch(
    *,
    accumulation: AnswerImportAccumulation,
    page_number: int,
    answers: Sequence[ExtractedAnswer],
) -> AnswerImportAccumulation:
    """把这一批里某一页的结果并入累积——**整页替换**，不是追加。

    幂等的全部机制就在这一行：同一页重发（网络重试、教师点了两遍"下一批"）得到的新累积
    与只发一次**逐字节相同**，因为旧记录被丢弃而不是被叠加上去。
    """
    pages = dict(accumulation.pages)
    pages[page_number] = tuple(answers)
    return AnswerImportAccumulation(pages=pages, binds=accumulation.binds)


def with_bind(
    *, accumulation: AnswerImportAccumulation, number: str, question_id: UUID
) -> AnswerImportAccumulation:
    """记下一条人工绑定（原样题号 → 题目 id）；同一题号重复绑定以最后一次为准。"""
    binds = dict(accumulation.binds)
    binds[number.strip()] = question_id
    return AnswerImportAccumulation(pages=accumulation.pages, binds=binds)


def find_extracted(
    accumulation: AnswerImportAccumulation, raw_number: str
) -> ExtractedAnswer | None:
    """在累积结果里找 ``raw_number`` 对应的那一条抽取答案。

    先按原样字符串精确匹配（``unknown_numbers`` 回传的就是原样题号，这是绑定的主路径），
    再退回按归一化题号匹配（防前端把 ``"01"`` 归一化成 ``"1"`` 再发回来）。找到多条时取
    第一条——同一页里同一题号重复出现时，模型自己的"合并更完整的答案"要求已经在提示词里，
    服务端不替它做合并。
    """
    target = raw_number.strip()
    normalized = normalize_answer_number(target)
    for answer in accumulation.flattened:
        if answer.number.strip() == target:
            return answer
    if not normalized:
        return None
    for answer in accumulation.flattened:
        if normalize_answer_number(answer.number) == normalized:
            return answer
    return None


def to_json(accumulation: AnswerImportAccumulation) -> dict[str, Any]:
    """累积结果 → ``answer_imports.result_json`` 的线上形状。

    ``{"pages": {"3": [{number, answer, analysis, confidence, section}], ...}}``；``binds``
    只在非空时出现（省一串没人看的空对象）。键顺序固定，便于测试逐字比对。
    """
    pages: dict[str, Any] = {
        str(page_number): [
            {
                "number": answer.number,
                "answer": answer.answer,
                "analysis": answer.analysis,
                "confidence": answer.confidence,
                "section": answer.section,
            }
            for answer in answers
        ]
        for page_number, answers in sorted(accumulation.pages.items())
    }
    payload: dict[str, Any] = {"pages": pages}
    if accumulation.binds:
        payload["binds"] = {
            number: str(question_id) for number, question_id in sorted(accumulation.binds.items())
        }
    return payload


def from_json(raw: Mapping[str, Any] | None) -> AnswerImportAccumulation:
    """``result_json`` → 累积结果。**宽容**解析：任何一处形状不对就当作没有那一项。

    这里刻意不像解析器那样抛异常——``result_json`` 是服务端自己写进去的，读它时唯一的
    失败模式是数据被外部改坏了；那种情况下"当作空累积、重新抽一遍"远比"整条导入永久 500"
    有用。空值/非对象/坏页号/坏 uuid 一律忽略。
    """
    if not isinstance(raw, Mapping):
        return AnswerImportAccumulation()
    pages: dict[int, tuple[ExtractedAnswer, ...]] = {}
    raw_pages = raw.get("pages")
    if isinstance(raw_pages, Mapping):
        for raw_page_number, raw_answers in raw_pages.items():
            page_number = _as_int(raw_page_number)
            if page_number is None or not isinstance(raw_answers, list):
                continue
            answers: list[ExtractedAnswer] = []
            for raw_answer in raw_answers:
                if not isinstance(raw_answer, Mapping):
                    continue
                section = _as_text(raw_answer.get("section")).strip()
                answers.append(
                    ExtractedAnswer(
                        number=_as_text(raw_answer.get("number")),
                        answer=_as_text(raw_answer.get("answer")),
                        analysis=_as_text(raw_answer.get("analysis")),
                        confidence=_coerce_confidence(raw_answer.get("confidence")),
                        section=section or None,
                    )
                )
            pages[page_number] = tuple(answers)

    binds: dict[str, UUID] = {}
    raw_binds = raw.get("binds")
    if isinstance(raw_binds, Mapping):
        for raw_number, raw_id in raw_binds.items():
            try:
                binds[str(raw_number)] = UUID(str(raw_id))
            except (ValueError, AttributeError, TypeError):
                continue
    return AnswerImportAccumulation(pages=pages, binds=binds)


def _as_int(value: object) -> int | None:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return None


# ── 四类分区（含人工绑定）────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AnswerImportMatches:
    """三个端点回给前端的四类分区（``answer_matching.AnswerMatchResult`` 的同形孪生）。

    单独定一个 dataclass 而不是直接复用 ``AnswerMatchResult``：绑定会改写全部四类分区，
    这里返回的是"套过绑定之后"的结果，名字必须和"裸匹配结果"区分开，否则调用点很容易
    误以为它就是 ``match_answers()`` 的返回值。
    """

    matches: tuple[AnswerMatch, ...]
    low_confidence_numbers: tuple[str, ...]
    unknown_numbers: tuple[str, ...]
    missing_numbers: tuple[str, ...]


def assemble_answer_import_matches(
    *,
    questions: Sequence[TargetQuestion],
    section_keys: Mapping[UUID, Sequence[str]] | None,
    accumulation: AnswerImportAccumulation,
) -> AnswerImportMatches:
    """对整个累积集合做匹配，再套上人工绑定——三个端点共用的**唯一**四类分区出口。

    没有绑定时逐字返回 ``match_answers()`` 的结果（有单测钉住这一点，见模块 docstring）。
    有绑定时的三处改写：

    - ``matches``：绑定的抽取项以目标题的 ``section_id``/``number`` 重写成一条命中
      （绑定是教师的显式指派，不受"归一化题号相等"约束——题号本身可以不同）。
    - ``unknown_numbers``：该原样题号划掉（这是硬伤 #5"绑定后该项消失"的字面实现）。
    - ``low_confidence_numbers``/``missing_numbers``：命中集变了，两者都由本模块的
      ``_low_confidence_numbers``/``_missing_numbers`` 从**最终**命中集重算。

    绑定指向的题目不存在时跳过（端点已经先做过 404 校验，这里是纵深防御），
    但该题号仍然从 ``unknown_numbers`` 里划掉——教师已经处理过它了。
    """
    extracted = accumulation.flattened
    matched: AnswerMatchResult = match_answers(
        questions=questions, extracted=extracted, section_keys=section_keys
    )
    if not accumulation.binds:
        return AnswerImportMatches(
            matches=matched.matches,
            low_confidence_numbers=matched.low_confidence_numbers,
            unknown_numbers=matched.unknown_numbers,
            missing_numbers=matched.missing_numbers,
        )

    questions_by_id = {question.question_id: question for question in questions}
    matches = list(matched.matches)
    unknown_numbers = list(matched.unknown_numbers)
    for raw_number, question_id in accumulation.binds.items():
        normalized = normalize_answer_number(raw_number)
        unknown_numbers = [
            number
            for number in unknown_numbers
            if number != raw_number
            and not (normalized and normalize_answer_number(number) == normalized)
        ]
        target = questions_by_id.get(question_id)
        source = find_extracted(accumulation, raw_number)
        if target is None or source is None:
            continue
        # 同一道题被绑两次/又被匹配层命中的，以绑定为准（教师显式操作 > 模型输出）。
        matches = [match for match in matches if match.question_id != question_id]
        matches.append(
            AnswerMatch(
                section_id=target.section_id,
                number=target.number,
                question_id=target.question_id,
                confidence=source.confidence,
                answer_text=source.answer,
                analysis_text=source.analysis,
            )
        )
    return AnswerImportMatches(
        matches=tuple(matches),
        low_confidence_numbers=_low_confidence_numbers(matches),
        unknown_numbers=tuple(unknown_numbers),
        missing_numbers=_missing_numbers(questions, matches),
    )


# ── 跨页同题合并 ────────────────────────────────────────────────


def merge_matches_by_question(matches: Sequence[AnswerMatch]) -> tuple[AnswerMatch, ...]:
    """把同一道题的多条命中并成一条——跨页重复题号的补丁（一页一次模型调用的代价）。

    ``match_answers()`` 按**抽取项**输出命中，同一 ``question_id`` 可能出现多条：一道题的
    答案与解析分印在相邻两页上时，两页各回一条。这个函数把它们并成一条，规则如下（全部
    确定性、与输入页序无关）：

    - **分组**：按 ``question_id``；输出保持每组**首次出现**的先后顺序（``dict`` 保序）。
    - **base 记录**：组内 ``confidence`` 最高的一条；同分取输入顺序里靠前的那条。``section_id``
      /``number``/``question_id`` 三项取自它——题号回显与节归属应当来自最可信的那次识别。
    - **``answer_text``**：按 ``confidence`` 降序（同分保持输入顺序）取**第一条非空白**的值；
      全组都空白则 ``""``。
    - **``analysis_text``**：同一条规则**独立**施加——所以 A 页的答案与 B 页的解析能拼起来，
      这正是"合并更完整的答案和解析"在服务端的落点。
    - **``confidence``**：组内**最大值**（合并后这条命中至少和它最可信的那条一样可信）。

    单条命中原样返回（恒等），空输入返回空元组——端点在写库与组装响应两处都无脑调它，
    不需要先判断"有没有重复"。
    """
    groups: dict[UUID, list[AnswerMatch]] = {}
    for match in matches:
        groups.setdefault(match.question_id, []).append(match)

    merged: list[AnswerMatch] = []
    for group in groups.values():
        # 稳定排序：置信度降序，同分保持输入顺序（``sorted`` 是稳定排序）。
        ranked = sorted(group, key=lambda match: -match.confidence)
        base = ranked[0]
        merged.append(
            AnswerMatch(
                section_id=base.section_id,
                number=base.number,
                question_id=base.question_id,
                confidence=max(match.confidence for match in group),
                answer_text=next(
                    (match.answer_text for match in ranked if match.answer_text.strip()), ""
                ),
                analysis_text=next(
                    (match.analysis_text for match in ranked if match.analysis_text.strip()), ""
                ),
            )
        )
    return tuple(merged)


def _low_confidence_numbers(matches: Iterable[AnswerMatch]) -> tuple[str, ...]:
    """``answer_matching`` 规则 4 的低置信分区，逐条复刻（阈值与去重口径都以那个模块为准）。"""
    low: list[str] = []
    seen: set[str] = set()
    for match in matches:
        if match.confidence < LOW_CONFIDENCE_THRESHOLD and match.number not in seen:
            seen.add(match.number)
            low.append(match.number)
    return tuple(low)


def _missing_numbers(
    questions: Sequence[TargetQuestion], matches: Iterable[AnswerMatch]
) -> tuple[str, ...]:
    """``answer_matching`` 规则 4 的"仍缺答案"分区，逐条复刻。

    判据 = 目标题现有答案为空 **且** 没有任何命中提供**非空答案文本**（只带解析的命中不算
    补上了答案）。
    """
    answered = {match.question_id for match in matches if match.answer_text.strip()}
    missing: list[str] = []
    seen: set[str] = set()
    for question in questions:
        if question.question_id in answered or question.answer.strip():
            continue
        if question.number not in seen:
            seen.add(question.number)
            missing.append(question.number)
    return tuple(missing)


def strip_empty_answers(answers: Sequence[ExtractedAnswer]) -> tuple[ExtractedAnswer, ...]:
    """去掉"答案与解析都为空"的抽取项——它们既不是可写入的答案，也不该占 ``result_json``。

    ``match_answers`` 自己也会丢弃它们（硬伤 #4 的旧实现是 ``answer || analysis ? [...] : []``），
    这里是同一规则的**存储侧**清理：累积进 ``result_json`` 的东西应当是"模型确实说了点什么"
    的结果，否则一次模型胡言乱语的调用会永久留在累积里，每次重新拉取都要再处理一遍。
    """
    return tuple(
        answer for answer in answers if answer.answer.strip() or answer.analysis.strip()
    )


__all__ = [
    "ANSWER_IMPORT_SYSTEM_PROMPT",
    "MAX_BATCH_PAGES",
    "AnswerImportAccumulation",
    "AnswerImportMatches",
    "AnswerImportTarget",
    "assemble_answer_import_matches",
    "build_answer_import_user_text",
    "find_extracted",
    "from_json",
    "merge_batch",
    "merge_matches_by_question",
    "parse_answer_import_response",
    "strip_empty_answers",
    "to_json",
    "with_bind",
]
