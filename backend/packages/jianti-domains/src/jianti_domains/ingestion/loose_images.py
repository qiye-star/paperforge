"""待绑定图片（docs/rebuild/10e §二，决策 31~33）的纯逻辑：候选组装、重新识别时的替换计划。

路径 A 把「上一题文字已结束、下一题题号之前」（以及节首）的图判成空档，不自动归属任何一题；这些图落成
``document_images`` 行（``pending``），由教师绑到题、绑成共用材料的图，或忽略。本模块只做与 IO
无关的决定——**落库什么**（``build_loose_image_drafts``）、**重新识别时怎么替换**
（``plan_loose_image_replacement``）——SQL 在 ``jianti_adapters.ingestion.repository``；以及教师勾了几道题
之后**这张图落到哪里**（``plan_bind_target``，§8.1 决策 37）、什么样的材料只剩空壳该删（``is_bare_material``）
——SQL 在 ``jianti_api.routers.documents``。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

from jianti_domains.enums import LooseImageStatus
from jianti_domains.ingestion.integrity import is_valid_question_number
from jianti_domains.ingestion.ports import LooseImageCandidate, LooseImageDraft, SourcePage
from jianti_domains.ingestion.schema import LooseImageNeighbor, ParsedLooseImage


def _candidate(
    neighbor: LooseImageNeighbor | None,
    *,
    relation: Literal["before", "after"],
    suggested: bool,
    section_ids: Mapping[str, UUID],
) -> LooseImageCandidate | None:
    if neighbor is None:
        return None
    section_id = section_ids.get(neighbor.section_label)
    if section_id is None:
        return None
    return LooseImageCandidate(
        section_id=section_id, number=neighbor.number, relation=relation, suggested=suggested
    )


def build_loose_image_drafts(
    loose_images: Sequence[ParsedLooseImage],
    *,
    section_ids: Mapping[str, UUID],
    pages: Sequence[SourcePage],
) -> tuple[LooseImageDraft, ...]:
    """路径 A 的空档图 → 落库草稿。

    - **候选顺序**：下一题（``after``）在前、上一题（``before``）在后——决策 32「候选里下一题排第一」。
      ``suggested`` 只可能落在 ``after`` 那一个候选上（下一题题干带引用提示词）；它只是建议，不据此绑定。
    - 节名解析不到的候选丢弃（旧协议下两路节名可能对不上，同 ``_persist_materials`` 的口径），图本身照样
      落库——没有候选的图教师仍可从「其他题…」里挑。
    - 页码不在本文档里的图丢弃：绑定时要从那一页的页图裁剪，页不存在就无从绑起。
    - 同一 ``(page_number, image_id)`` 只取第一条（``parse_result_json`` 已去重，这里再兜一次）。
    """
    page_ids = {page.page_number: page.id for page in pages}
    drafts: dict[tuple[int, str], LooseImageDraft] = {}
    for image in loose_images:
        key = (image.page_number, image.image_id)
        if key in drafts or image.page_number not in page_ids:
            continue
        candidates = tuple(
            candidate
            for candidate in (
                _candidate(
                    image.after, relation="after", suggested=image.suggested_after, section_ids=section_ids
                ),
                _candidate(image.before, relation="before", suggested=False, section_ids=section_ids),
            )
            if candidate is not None
        )
        drafts[key] = LooseImageDraft(
            page_id=page_ids[image.page_number],
            page_number=image.page_number,
            image_key=image.image_id,
            bbox=dict(image.bbox),
            native_width=image.native_width,
            native_height=image.native_height,
            reason=image.reason,
            candidates=candidates,
        )
    return tuple(drafts.values())


def resolve_candidates(
    candidates: Sequence[LooseImageCandidate], question_ids: Mapping[tuple[UUID, str], UUID]
) -> list[dict[str, Any]]:
    """候选 (节, 题号) → ``document_images.candidates`` 的 JSON 形状 ``[{questionId, relation, suggested}]``。

    ``question_ids`` 是本文档 ``(section_id, number) -> questions.id``；解析不到的候选丢弃（docs/rebuild/10e
    §2.1）。同一道题同时是上一题与下一题（不会发生，防御）时只留第一次出现的那条。键用**字面 camelCase**：
    这是落库的 JSON，不经过 ``CamelModel``。
    """
    result: list[dict[str, Any]] = []
    seen: set[UUID] = set()
    for candidate in candidates:
        question_id = question_ids.get((candidate.section_id, candidate.number))
        if question_id is None or question_id in seen:
            continue
        seen.add(question_id)
        result.append(
            {"questionId": str(question_id), "relation": candidate.relation, "suggested": candidate.suggested}
        )
    return result


@dataclass(frozen=True, slots=True)
class ExistingLooseImage:
    """库里已有的一行待绑定图片（替换计划的输入）。"""

    id: UUID
    page_number: int
    image_key: str
    status: LooseImageStatus


@dataclass(frozen=True, slots=True)
class LooseImagePlan:
    """``plan_loose_image_replacement`` 的输出：三组互不相交的写操作。"""

    #: 仍是 ``pending`` 的旧行 → 用这一次的草稿原地更新（行 id 不变，审核台开着也不会失联）。
    updates: tuple[tuple[UUID, LooseImageDraft], ...]
    #: 库里还没有的图 → 新插入为 ``pending``。
    inserts: tuple[LooseImageDraft, ...]
    #: 仍是 ``pending``、这一次的结果里却没有了的旧行 → 删除。
    deletes: tuple[UUID, ...]


def plan_loose_image_replacement(
    existing: Sequence[ExistingLooseImage], drafts: Sequence[LooseImageDraft]
) -> LooseImagePlan:
    """重新识别时待绑定图片的替换计划（docs/rebuild/10e §2.2）。

    - 已有决定（``bound``/``ignored``）的行按 ``(page_number, image_key)`` **一律保留、不重置**——不管
      这一次路径 A 还报不报它（验收：「重新识别不会把已绑定 / 已忽略的图变回待绑定」）；这一次又报了的
      同一张图也不再插入第二行。
    - ``pending`` 的行：这一次还在 → 原地更新；不在了 → 删除。
    - 其余草稿 → 新插入。
    """
    by_key = {(row.page_number, row.image_key): row for row in existing}
    updates: list[tuple[UUID, LooseImageDraft]] = []
    inserts: list[LooseImageDraft] = []
    seen: set[tuple[int, str]] = set()
    for draft in drafts:
        key = (draft.page_number, draft.image_key)
        if key in seen:
            continue
        seen.add(key)
        row = by_key.get(key)
        if row is None:
            inserts.append(draft)
        elif row.status is LooseImageStatus.PENDING:
            updates.append((row.id, draft))
    deletes = tuple(
        row.id
        for row in existing
        if row.status is LooseImageStatus.PENDING and (row.page_number, row.image_key) not in seen
    )
    return LooseImagePlan(updates=tuple(updates), inserts=tuple(inserts), deletes=deletes)


# ── 一图多题（docs/rebuild/10e §8.1，决策 37）──────────────────────────────


@dataclass(frozen=True, slots=True)
class SelectedQuestion:
    """绑定面板里勾选的一道题（``plan_bind_target`` 的输入）：``number`` 决定新建材料里的成员顺序，
    ``material_id`` 是它当前所属的材料（没有为 ``None``）。"""

    id: UUID
    number: str
    material_id: UUID | None


@dataclass(frozen=True, slots=True)
class ReleasedMaterial:
    """改绑时这张图当前所属的材料：成员，以及拿掉这张图之后它会不会只剩空壳、被拆掉
    （``dissolves``——``is_bare_material`` 对「除这张图以外」的状态求值）。"""

    id: UUID
    member_ids: frozenset[UUID]
    dissolves: bool


@dataclass(frozen=True, slots=True)
class BindTarget:
    """一张待绑定图片落到哪里，三者恰有一个：

    - ``question_id``：该题的题图（``question_assets``，``role = question``）；
    - ``material_id``：已有那则材料的图（``material_assets``）；
    - ``new_material_members``：新建一则人工材料（成员按这个顺序）再挂图。
    """

    question_id: UUID | None = None
    material_id: UUID | None = None
    new_material_members: tuple[UUID, ...] = ()

    def matches(self, *, bound_question_id: UUID | None, bound_material_id: UUID | None) -> bool:
        """与图片当前的绑定是不是同一个落点——改绑到同一个落点原样返回（不裁剪、不动任何行）。
        新建材料永远是新落点。"""
        if self.question_id is not None:
            return self.question_id == bound_question_id
        if self.material_id is not None:
            return self.material_id == bound_material_id
        return False


def _member_order_key(question: SelectedQuestion) -> tuple[int, int, str, str]:
    """新材料的成员顺序：合法题号按**数值**（``"2"`` 在 ``"10"`` 前，与审核列表同一口径），非法题号按原文排在
    后面，题目 id 兜底成全序。"""
    if is_valid_question_number(question.number):
        return (0, int(question.number), "", str(question.id))
    return (1, 0, question.number, str(question.id))


def plan_bind_target(
    selected: Sequence[SelectedQuestion], *, released: ReleasedMaterial | None = None
) -> BindTarget:
    """勾选的题 → 这张图落到哪里（决策 37）。调用方已保证 ``selected`` 不重复、同一文档同一节。

    - 1 道题 → 该题的题图；
    - ≥ 2 道题、**都**是同一则材料的成员（成员的子集就够）→ 那则材料的图；
    - 否则 → 新建人工材料，成员＝所选题、按题号顺序（已在别的材料里的题由调用方移过来）。

    ``released`` 只有改绑传：图当前所属的材料。它拿掉这张图就会被拆掉（``dissolves``）、而所选的题又不正好是
    它的全部成员时，不再挂回它——那则材料只为这张图存在，教师改了勾选就是要换一组成员——改为新建。所选的题
    正好是它的全部成员、或它还承载着别的东西（正文 / 框 / 别的图）时照常挂回它（``BindTarget.matches`` 为真，
    改绑原样返回）。
    """
    if not selected:
        raise ValueError("至少要选一道题")
    if len(selected) == 1:
        return BindTarget(question_id=selected[0].id)
    shared = {question.material_id for question in selected}
    if len(shared) == 1:
        (material_id,) = shared
        reshaped = (
            released is not None
            and released.id == material_id
            and released.dissolves
            and released.member_ids != frozenset(question.id for question in selected)
        )
        if material_id is not None and not reshaped:
            return BindTarget(material_id=material_id)
    ordered = sorted(selected, key=_member_order_key)
    return BindTarget(new_material_members=tuple(question.id for question in ordered))


def is_bare_material(*, content: str, has_regions: bool, has_assets: bool) -> bool:
    """正文为空（全是空白也算）、原卷上没有框、没有图——除了成员关系什么都不承载的材料（决策 37）。

    两处据此删材料：「≥ 2 题绑图」把成员移走之后**没有成员了**的材料；改绑 / 解除绑定拿掉它的图之后的材料
    （拆开，成员回到普通题）。
    """
    return not content.strip() and not has_regions and not has_assets
