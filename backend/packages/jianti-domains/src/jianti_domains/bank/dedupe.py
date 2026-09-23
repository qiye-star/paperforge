"""重复题目的去重排序与合并策略。

从 db/bootstrap.ts 的题号去重修复语句（新库启动时的第 21 条崩溃修复，见
docs/rebuild/04 §4.6）移植。新系统里 ``UNIQUE(document_id, section_id, number)``
唯一索引已经防住了*新的*重复写入，但合并策略本身是识题管道多次异常写入后留下的真实
故障知识——教师手工合并重复题目（10/11 阶段）时要复用同一套「保留哪条、怎么合并」的
规则，所以在这里把它当作纯函数留下来，而不是当历史垃圾删掉（R6）。

零 IO：只接收调用方（jianti_adapters 的运维修复命令）已经从数据库查出来的候选对象，
不在这里查询任何东西。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol
from uuid import UUID


class DuplicateCandidate(Protocol):
    """一条重复题目候选需要暴露的最小字段集合。

    调用方（adapters 层）传入 ORM 行本身即可——只要它满足这个协议，不需要转换成
    专门的 DTO。这样避免了「拿真实模型跑测试」和「拿假 DTO 跑测试」两套夹具打架。

    每个成员都用 ``@property`` 声明为只读——本模块只读取这些字段，从不写回；
    用普通属性声明的话，mypy 会把 Protocol 成员当成"可读写"来匹配，frozen 的
    dataclass（测试里的 FakeCandidate）或任何只读属性的实现都会被判定为不满足协议。
    """

    @property
    def id(self) -> UUID: ...
    @property
    def has_custom_bbox(self) -> bool:
        """bbox_json 不等于识题默认占位框（{"x":0,"y":0,"width":10,"height":10}）。"""
        ...
    @property
    def status(self) -> str: ...
    @property
    def page_number(self) -> int: ...
    @property
    def confidence(self) -> float: ...
    @property
    def created_at(self) -> datetime: ...
    @property
    def answer(self) -> str: ...
    @property
    def analysis(self) -> str: ...
    @property
    def score(self) -> float: ...
    @property
    def tag_ids(self) -> frozenset[UUID]: ...


_STATUS_RANK: dict[str, int] = {"approved": 0, "needs_attention": 1}
_STATUS_RANK_DEFAULT = 2


def duplicate_rank_key(
    candidate: DuplicateCandidate,
) -> tuple[int, int, int, float, datetime]:
    """排序键，越小越优先被保留。对应 db/bootstrap.ts 的 FIRST_VALUE OVER (ORDER BY …)：

    1. 有手工框选过的 bbox（非默认占位框）优先于默认框
    2. ``approved`` 优先于 ``needs_attention`` 优先于其它状态
    3. 有自定义 bbox 时按页码升序（更早出现的更可信）；否则按页码降序
       （旧注释的原意：没框选过的重复，随便留一条，但让排序稳定且和「有框选」分支反着走，
       避免两个分支同时偏向同一页导致系统性偏差）
    4. 置信度降序（更高的模型置信度优先）
    5. 创建时间升序（更早创建的优先，tie-break）
    """
    bbox_rank = 0 if candidate.has_custom_bbox else 1
    status_rank = _STATUS_RANK.get(candidate.status, _STATUS_RANK_DEFAULT)
    page_rank = candidate.page_number if candidate.has_custom_bbox else -candidate.page_number
    return (bbox_rank, status_rank, page_rank, -candidate.confidence, candidate.created_at)


def pick_keeper(candidates: list[DuplicateCandidate]) -> DuplicateCandidate:
    """从一组同 (document_id, section_id, number) 的重复候选里选出要保留的那条。"""
    if not candidates:
        msg = "candidates 不能为空"
        raise ValueError(msg)
    return min(candidates, key=duplicate_rank_key)


@dataclass(frozen=True, slots=True)
class MergeResult:
    """合并到保留题目上的字段。调用方据此对 keeper 行执行一次 UPDATE。"""

    answer: str
    analysis: str
    score: float
    tag_ids: frozenset[UUID] = field(default_factory=frozenset)


def _longest_non_empty(values: list[str]) -> str:
    non_empty = [v for v in values if v]
    if not non_empty:
        return ""
    return max(non_empty, key=len)


def merge_duplicates(keep: DuplicateCandidate, losers: list[DuplicateCandidate]) -> MergeResult:
    """把即将被删除的重复题目（losers）里的信息合并进保留的那条（keep）。

    对应 db/bootstrap.ts 的 UPDATE + INSERT OR IGNORE 组合：
    - answer / analysis：keep 为空时，取 losers 里最长的非空值；keep 非空则保持不变
    - score：keep 与所有 losers 里的最大值
    - tag_ids：keep 自身的标签与所有 losers 标签的并集（旧实现用 INSERT OR IGNORE 迁移）
    """
    answer = keep.answer if keep.answer else _longest_non_empty([loser.answer for loser in losers])
    analysis = keep.analysis if keep.analysis else _longest_non_empty([loser.analysis for loser in losers])
    score = max([keep.score, *(loser.score for loser in losers)])
    tag_ids = frozenset(keep.tag_ids).union(*(loser.tag_ids for loser in losers)) if losers else frozenset(
        keep.tag_ids
    )
    return MergeResult(answer=answer, analysis=analysis, score=score, tag_ids=tag_ids)
