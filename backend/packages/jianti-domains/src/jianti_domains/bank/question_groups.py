"""同一道题合并显示（``docs/rebuild/10f`` §四，决策 42）的规则：题目指纹、主版本、加入与离开。

同一道题可以随多份文档各自入库（每份文档的题一道不删、不改题号），在老师的题库里只出现一张卡。
「同一道题」由**题目指纹**判定：题型 + 归一化题干 + 选项 + 所属材料正文 + 题图张数；答案、解析、分值
不参与（纯试卷的题要能与答案卷的同一题合并）。宁可漏并、不可错并——错并等于题库里悄悄少了一道题：

- 题干太短（``MIN_STEM_CHARS``）不合并；
- 同一份文档里的两道题永不合并，且一份文档里指纹相同的几道题**都不参与**（指纹连它们都分不开）；
- 教师拆开过的题不再自动合并（``merge_opt_out``，由调用方判断）。

与同目录的 ``dedupe.py`` 无关：那是同一份文档里同题号重复写入的崩溃修复（会删行），这里一行不删。

纯函数，零 IO——数据库读写在 ``jianti_adapters.bank.question_groups``。
"""

from __future__ import annotations

import hashlib
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Final
from uuid import UUID

from jianti_domains.text_compare import normalize_text

#: 指纹格式版本——改了指纹的组成就换一个，旧指纹与新指纹不会误认成同一道题。
FINGERPRINT_VERSION: Final = "v1"
#: 归一化（再去掉填空下划线）后题干少于这么多字，就不参与合并（「____」「如图」这类题干分不开不同的题）。
MIN_STEM_CHARS: Final = 6
_SEPARATOR: Final = "\x1f"


def comparable_stem(stem: str) -> str:
    """题干的比较态：``normalize_text`` 再去掉下划线（完形填空、填空题的横线 ``____``）。"""
    return normalize_text(stem).replace("_", "")


def question_fingerprint(
    *,
    type: str,
    stem: str,
    options: Sequence[Mapping[str, object]] | None,
    material_content: str | None,
    image_count: int,
) -> str | None:
    """题目指纹（sha256 十六进制）；题干太短返回 ``None``（不参与合并）。

    ``image_count`` 只数题面与选项的图（``role ∈ {question, option}``），答案图不算——答案卷比试卷多出来的
    解析配图不该让同一道题对不上。
    """
    stem_key = comparable_stem(stem)
    if len(stem_key) < MIN_STEM_CHARS:
        return None
    option_key = "|".join(
        f"{normalize_text(str(option.get('key', '')))}:{normalize_text(str(option.get('content', '')))}"
        for option in options or ()
    )
    material_key = normalize_text(material_content or "")
    payload = _SEPARATOR.join(
        [FINGERPRINT_VERSION, type, stem_key, option_key, material_key, str(image_count)]
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def ambiguous_fingerprints(fingerprints: Iterable[str | None]) -> frozenset[str]:
    """一份文档里出现两次以上的指纹——这些题都不参与合并（拿去跨文档配对会错配，如完形填空的几个空）。"""
    counts = Counter(fp for fp in fingerprints if fp is not None)
    return frozenset(fp for fp, count in counts.items() if count > 1)


def has_answer(*, answer_status: str, answer: str) -> bool:
    """「有答案」：``answer_status = present`` 且答案不是空白。"""
    return answer_status == "present" and bool(answer.strip())


@dataclass(frozen=True, slots=True)
class MemberFacts:
    """排主版本要看的几项（由调用方从题目行翻译而来）。"""

    question_id: UUID
    document_id: UUID
    has_answer: bool
    has_analysis: bool
    created_at: datetime


def main_rank_key(member: MemberFacts) -> tuple[bool, bool, datetime, str]:
    """越小越优先当主版本：有答案 > 有解析 > 更早创建（``id`` 兜底，保证稳定）。"""
    return (not member.has_answer, not member.has_analysis, member.created_at, str(member.question_id))


def choose_main(members: Sequence[MemberFacts]) -> MemberFacts:
    if not members:
        msg = "choose_main 需要至少一道题"
        raise ValueError(msg)
    return min(members, key=main_rank_key)


def should_switch_main_on_join(*, main: MemberFacts, newcomer: MemberFacts, pinned: bool) -> bool:
    """新来的一份加入已有的组时，要不要自动改为显示它（决策 42）：

    只在教师没指定过主版本、当前主版本没有答案、新来的有答案时换——先导入纯试卷、后导入答案卷的情形。
    """
    return not pinned and not main.has_answer and newcomer.has_answer


@dataclass(frozen=True, slots=True)
class LeavePlan:
    #: 离开的是主版本时，接任的那道题；离开的不是主版本或组里没人了为 ``None``。
    new_main: MemberFacts | None
    #: 离开后组里不足两道题——解散（删组，剩下那道回到「不在组里」）。
    dissolve: bool


def plan_leave(*, remaining: Sequence[MemberFacts], leaving_is_main: bool) -> LeavePlan:
    """一道题离开组（拆开 / 改回待复核 / 所在文档被删）之后组的样子。``remaining`` 不含离开的那道。"""
    new_main = choose_main(remaining) if leaving_is_main and remaining else None
    return LeavePlan(new_main=new_main, dissolve=len(remaining) < 2)


def answers_disagree(answers: Iterable[str]) -> bool:
    """组内有答案的几份，答案（``normalize_text`` 后）不全相同——卡片上标「各来源答案不一致」。"""
    distinct = {normalize_text(answer) for answer in answers if answer.strip()}
    return len(distinct) > 1
