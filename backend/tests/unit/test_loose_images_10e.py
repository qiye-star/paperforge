"""docs/rebuild/10e §二（决策 31~35）的纯逻辑：待绑定图片的反序列化 / 候选组装 / 重新识别替换计划、
答案区按 part 替换、入库门槛的 ``pending_images`` 档、漏题检查条的 ``pending_image``。

全部零 IO——输入是手写的值对象，断网可跑。
"""

from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from jianti_domains.enums import AssetRole, LooseImageReason, LooseImageStatus, RegionPart, RegionSource
from jianti_domains.ingestion.integrity import (
    DocumentIntegrity,
    IntegrityCode,
    PendingImage,
    SectionIntegrity,
    build_integrity,
    integrity_failure,
    review_ready,
)
from jianti_domains.ingestion.loose_images import (
    BindTarget,
    ExistingLooseImage,
    ReleasedMaterial,
    SelectedQuestion,
    build_loose_image_drafts,
    is_bare_material,
    plan_bind_target,
    plan_loose_image_replacement,
    resolve_candidates,
)
from jianti_domains.ingestion.parse_result_json import (
    deserialize_parse_result,
    deserialize_parsed_image,
    deserialize_parsed_loose_image,
)
from jianti_domains.ingestion.ports import LooseImageCandidate, LooseImageDraft, RegionDraft, SourcePage
from jianti_domains.ingestion.regions import main_box_region, plan_region_replacement
from jianti_domains.ingestion.review_view import DiagnosticLooseImage, review_diagnostics
from jianti_domains.ingestion.schema import LooseImageNeighbor, ParsedLooseImage, SpanPart

_BOX = {"x": 15.0, "y": 46.4, "width": 69.0, "height": 4.5}


def _raw_loose(**overrides: object) -> dict[str, object]:
    """2021答案 第 12 页那张短文图的形状（docs/rebuild/10e §1.3）。"""
    raw: dict[str, object] = {
        "imageId": "img_p11_2",
        "pageNumber": 12,
        "bbox": dict(_BOX),
        "nativeWidth": 1380,
        "nativeHeight": 90,
        "before": {"sectionLabel": "语文部分", "number": "10"},
        "after": {"sectionLabel": "语文部分", "number": "11"},
        "suggested": "after",
        "reason": "after_answer",
    }
    raw.update(overrides)
    return raw


# ── 反序列化（容错）──────────────────────────────────────────────────


def test_loose_image_deserializes_the_spec_shape() -> None:
    image = deserialize_parsed_loose_image(_raw_loose())
    assert image == ParsedLooseImage(
        image_id="img_p11_2",
        page_number=12,
        bbox=_BOX,
        native_width=1380,
        native_height=90,
        before=LooseImageNeighbor(section_label="语文部分", number="10"),
        after=LooseImageNeighbor(section_label="语文部分", number="11"),
        suggested_after=True,
        reason=LooseImageReason.AFTER_ANSWER,
    )


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"imageId": ""}, id="empty_image_id"),
        pytest.param({"imageId": 7}, id="non_string_image_id"),
        pytest.param({"pageNumber": 0}, id="page_zero"),
        pytest.param({"pageNumber": True}, id="page_bool"),
        pytest.param({"bbox": {"x": 1, "y": 2, "width": 0, "height": 3}}, id="zero_width"),
        pytest.param({"bbox": {"x": 1, "y": 2, "width": 3}}, id="bbox_missing_key"),
        pytest.param({"bbox": {"x": 1, "y": float("nan"), "width": 3, "height": 3}}, id="bbox_nan"),
        pytest.param({"reason": "somewhere"}, id="unknown_reason"),
        pytest.param({"reason": None}, id="missing_reason"),
    ],
)
def test_malformed_loose_images_are_dropped(overrides: dict[str, object]) -> None:
    assert deserialize_parsed_loose_image(_raw_loose(**overrides)) is None


def test_bad_optional_fields_only_lose_that_field() -> None:
    image = deserialize_parsed_loose_image(
        _raw_loose(before=None, after={"sectionLabel": "语文部分"}, suggested="before", nativeWidth=-3)
    )
    assert image is not None
    assert (image.before, image.after, image.suggested_after, image.native_width) == (None, None, False, None)


def test_parse_result_reads_loose_images_and_dedupes_by_page_and_image_id() -> None:
    result = deserialize_parse_result(
        {
            "sections": [],
            "questions": [],
            "looseImages": [
                _raw_loose(),
                _raw_loose(bbox={"x": 0, "y": 0, "width": 1, "height": 1}),  # 同键第二条：丢弃
                _raw_loose(pageNumber=13, imageId="img_p12_1", reason="section_leading", before=None),
                {"garbage": True},
            ],
        }
    )
    assert result is not None
    assert [(image.page_number, image.image_id, image.bbox["y"]) for image in result.loose_images] == [
        (12, "img_p11_2", 46.4),
        (13, "img_p12_1", 46.4),
    ]
    # 旧客户端不传 looseImages → 空元组（10d 行为）。
    legacy = deserialize_parse_result({"sections": [], "questions": []})
    assert legacy is not None and legacy.loose_images == ()


def test_image_role_hint_answer_maps_to_answer_role_and_unknown_hints_are_ignored() -> None:
    base = {"imageId": "a", "pageNumber": 1, "x": 1.0, "y": 2.0, "width": 3.0, "height": 4.0}
    assert deserialize_parsed_image({**base, "roleHint": "answer"}).role_hint is AssetRole.ANSWER
    assert deserialize_parsed_image({**base, "roleHint": None}).role_hint is None
    assert deserialize_parsed_image({**base, "roleHint": "decorative"}).role_hint is None


# ── 候选组装 ─────────────────────────────────────────────────────────


def _page(number: int) -> SourcePage:
    return SourcePage(id=uuid4(), page_number=number, storage_key="k", width=1, height=1, byte_size=0)


def _loose(**overrides: object) -> ParsedLooseImage:
    image = deserialize_parsed_loose_image(_raw_loose(**overrides))
    assert image is not None
    return image


def test_candidates_put_the_next_question_first_and_only_it_carries_the_suggestion() -> None:
    section_id = uuid4()
    pages = (_page(12),)
    (draft,) = build_loose_image_drafts([_loose()], section_ids={"语文部分": section_id}, pages=pages)
    assert draft.candidates == (
        LooseImageCandidate(section_id=section_id, number="11", relation="after", suggested=True),
        LooseImageCandidate(section_id=section_id, number="10", relation="before", suggested=False),
    )
    assert (draft.page_id, draft.page_number, draft.image_key, draft.reason) == (
        pages[0].id,
        12,
        "img_p11_2",
        LooseImageReason.AFTER_ANSWER,
    )
    assert (draft.native_width, draft.native_height, dict(draft.bbox)) == (1380, 90, _BOX)


def test_unresolvable_sections_drop_the_candidate_and_off_document_pages_drop_the_image() -> None:
    section_id = uuid4()
    drafts = build_loose_image_drafts(
        [
            _loose(before={"sectionLabel": "别的节", "number": "3"}, suggested=None),
            _loose(pageNumber=99, imageId="off_document"),
        ],
        section_ids={"语文部分": section_id},
        pages=(_page(12),),
    )
    (draft,) = drafts  # 第 99 页不在本文档：无从裁剪，整张丢弃
    assert draft.candidates == (
        LooseImageCandidate(section_id=section_id, number="11", relation="after", suggested=False),
    )


def test_resolve_candidates_keeps_only_questions_of_this_document() -> None:
    section_id, q11 = uuid4(), uuid4()
    candidates = (
        LooseImageCandidate(section_id=section_id, number="11", relation="after", suggested=True),
        LooseImageCandidate(section_id=section_id, number="10", relation="before", suggested=False),
    )
    assert resolve_candidates(candidates, {(section_id, "11"): q11}) == [
        {"questionId": str(q11), "relation": "after", "suggested": True}
    ]


# ── 重新识别的替换计划 ────────────────────────────────────────────────


def _draft(page: int, key: str) -> LooseImageDraft:
    return LooseImageDraft(
        page_id=None,
        page_number=page,
        image_key=key,
        bbox=_BOX,
        native_width=None,
        native_height=None,
        reason=LooseImageReason.AFTER_ANSWER,
        candidates=(),
    )


def test_replacement_keeps_decisions_updates_pending_and_deletes_vanished_pending() -> None:
    bound, ignored, pending_kept, pending_gone, decided_gone = (uuid4() for _ in range(5))
    existing = [
        ExistingLooseImage(bound, 12, "a", LooseImageStatus.BOUND),
        ExistingLooseImage(ignored, 13, "b", LooseImageStatus.IGNORED),
        ExistingLooseImage(pending_kept, 14, "c", LooseImageStatus.PENDING),
        ExistingLooseImage(pending_gone, 15, "d", LooseImageStatus.PENDING),
        ExistingLooseImage(decided_gone, 16, "e", LooseImageStatus.IGNORED),
    ]
    drafts = [_draft(12, "a"), _draft(13, "b"), _draft(14, "c"), _draft(20, "new"), _draft(20, "new")]

    plan = plan_loose_image_replacement(existing, drafts)

    # 已有决定的两张：这次又报了也不动、不插第二行；这次没报的已忽略那张也保留（不在 deletes 里）。
    assert [row_id for row_id, _ in plan.updates] == [pending_kept]
    assert [(draft.page_number, draft.image_key) for draft in plan.inserts] == [(20, "new")]
    assert plan.deletes == (pending_gone,)


def test_replacement_with_no_prior_rows_inserts_everything() -> None:
    plan = plan_loose_image_replacement([], [_draft(1, "x"), _draft(2, "y")])
    assert (len(plan.updates), len(plan.inserts), plan.deletes) == (0, 2, ())


# ── 答案区：按 part 分别替换（决策 35）──────────────────────────────────


def _region(part: RegionPart, page: int, y: float) -> RegionDraft:
    return RegionDraft(
        page_id=None,
        page_number=page,
        bbox={"x": 5.0, "y": y, "width": 90.0, "height": 10.0},
        source=RegionSource.AUTO_TEXT,
        part=part,
    )


def test_region_plan_without_position_data_touches_nothing() -> None:
    assert plan_region_replacement((), manual_parts=()) == {}


def test_region_plan_replaces_both_parts_when_nothing_is_manual() -> None:
    question, answer = _region(RegionPart.QUESTION, 1, 10.0), _region(RegionPart.ANSWER, 1, 40.0)
    plan = plan_region_replacement((question, answer), manual_parts=())
    assert plan == {RegionPart.QUESTION: (question,), RegionPart.ANSWER: (answer,)}
    assert main_box_region(plan) == question


def test_a_manual_part_is_left_alone_while_the_other_part_is_replaced() -> None:
    question, answer = _region(RegionPart.QUESTION, 1, 10.0), _region(RegionPart.ANSWER, 2, 5.0)
    only_answer = plan_region_replacement((question, answer), manual_parts={RegionPart.QUESTION})
    assert only_answer == {RegionPart.ANSWER: (answer,)}
    # 题面框是教师的 → 主框不跟答案区同步。
    assert main_box_region(only_answer) is None

    only_question = plan_region_replacement((question, answer), manual_parts={RegionPart.ANSWER})
    assert only_question == {RegionPart.QUESTION: (question,)}


def test_a_part_missing_from_this_run_is_cleared_not_kept() -> None:
    """这次路径 A 没认出答案区：旧的 auto 答案区删掉（只删不插），题面照常替换。"""
    question = _region(RegionPart.QUESTION, 1, 10.0)
    plan = plan_region_replacement((question,), manual_parts=())
    assert plan == {RegionPart.QUESTION: (question,), RegionPart.ANSWER: ()}


def test_span_part_is_the_region_part_enum() -> None:
    assert SpanPart is RegionPart


# ── 入库门槛：pending_images 档（决策 33）─────────────────────────────


_ONE_QUESTION = (
    SectionIntegrity(section_id=uuid4(), ordinal=1, label="s", is_question_section=True, numbers=(1,)),
)


def _ready_doc(
    *, pending: tuple[PendingImage, ...] = (), sections: tuple[SectionIntegrity, ...] = _ONE_QUESTION
) -> DocumentIntegrity:
    return build_integrity(
        document_id=uuid4(),
        tenant_id=uuid4(),
        page_count=2,
        stored_page_numbers=(1, 2),
        complete_page_numbers=(1, 2),
        sections=sections,
        pending_images=pending,
    )


def test_pending_images_block_review_with_the_lowest_priority_tier() -> None:
    first, second, third = uuid4(), uuid4(), uuid4()
    doc = _ready_doc(
        pending=(PendingImage(third, 14), PendingImage(first, 12), PendingImage(second, 13)),
    )
    assert review_ready(doc) is False
    failure = integrity_failure(doc)
    assert failure is not None
    assert (failure.code, failure.numbers) == (IntegrityCode.PENDING_IMAGES, (12, 13, 14))
    # build_integrity 按页码排好序——横幅与 pendingImageIds 的顺序就是这个。
    assert [image.id for image in doc.pending_images] == [first, second, third]


def test_every_other_tier_outranks_pending_images() -> None:
    doc = _ready_doc(pending=(PendingImage(uuid4(), 1),), sections=())
    failure = integrity_failure(doc)
    assert failure is not None and failure.code is IntegrityCode.NO_QUESTIONS


def test_without_pending_images_the_document_is_ready() -> None:
    doc = _ready_doc()
    assert review_ready(doc) is True and integrity_failure(doc) is None


# ── 漏题检查条：pending_image ───────────────────────────────────────


def test_pending_images_become_diagnostics_sorted_with_the_rest() -> None:
    first, second = uuid4(), uuid4()
    diagnostics = review_diagnostics(
        parse_diagnostics=(),
        sections=(),
        questions=(),
        page_numbers=(1, 2),
        region_page_numbers=set(),
        has_text_result=True,
        pending_images=(DiagnosticLooseImage(second, 2, 30.0), DiagnosticLooseImage(first, 2, 10.0)),
    )
    assert [(d.kind, d.page_number, d.y, d.loose_image_id, d.question_id) for d in diagnostics] == [
        ("pending_image", 2, 10.0, first, None),
        ("pending_image", 2, 30.0, second, None),
    ]


# ── 一图多题：落点（§8.1，决策 37）──────────────────────────────────


def _selected(number: str, material_id: UUID | None = None) -> SelectedQuestion:
    return SelectedQuestion(id=uuid4(), number=number, material_id=material_id)


def test_one_selected_question_is_that_question() -> None:
    only = _selected("11", uuid4())
    assert plan_bind_target([only]) == BindTarget(question_id=only.id)


def test_questions_all_in_one_material_reuse_it_even_as_a_subset() -> None:
    material = uuid4()
    # 材料里还有别的成员也没关系——所选题都在它里面就够了。
    selected = [_selected("12", material), _selected("11", material)]
    assert plan_bind_target(selected) == BindTarget(material_id=material)


_M1, _M2 = uuid4(), uuid4()


@pytest.mark.parametrize(
    ("twelve_in", "two_in"),
    [
        pytest.param(_M1, None, id="one_plain"),
        pytest.param(None, None, id="all_plain"),
        pytest.param(_M1, _M2, id="two_materials"),
    ],
)
def test_otherwise_a_new_material_with_members_in_number_order(
    twelve_in: UUID | None, two_in: UUID | None
) -> None:
    twelve, two = _selected("12", twelve_in), _selected("2", two_in)
    target = plan_bind_target([twelve, two])
    # 按数值：2 在 12 前（字符串排序会反过来）。
    assert target == BindTarget(new_material_members=(two.id, twelve.id))


def test_invalid_numbers_sort_after_valid_ones_in_a_new_material() -> None:
    odd, ten, three = _selected("5-1"), _selected("10"), _selected("3")
    assert plan_bind_target([odd, ten, three]).new_material_members == (three.id, ten.id, odd.id)


def test_plan_needs_at_least_one_question() -> None:
    with pytest.raises(ValueError, match="至少"):
        plan_bind_target([])


def test_rebind_reshapes_a_material_that_only_exists_for_this_image() -> None:
    material = uuid4()
    eleven, twelve, thirteen = (_selected(n, material) for n in ("11", "12", "13"))
    members = frozenset({eleven.id, twelve.id, thirteen.id})
    bare = ReleasedMaterial(id=material, member_ids=members, dissolves=True)
    # 那则材料只为这张图存在：少勾一题就是要换成员 → 新建（旧的会被拆掉）。
    assert plan_bind_target([eleven, twelve], released=bare) == BindTarget(
        new_material_members=(eleven.id, twelve.id)
    )
    # 正好是全部成员 → 还是它（改绑原样返回）。
    assert plan_bind_target([thirteen, eleven, twelve], released=bare) == BindTarget(material_id=material)
    # 它还承载着别的东西（正文 / 框 / 别的图）→ 子集照常挂回它。
    kept = ReleasedMaterial(id=material, member_ids=members, dissolves=False)
    assert plan_bind_target([eleven, twelve], released=kept) == BindTarget(material_id=material)
    # 放掉的是另一则材料 → 与它无关，照常按子集挂。
    other = ReleasedMaterial(id=uuid4(), member_ids=frozenset(), dissolves=True)
    assert plan_bind_target([eleven, twelve], released=other) == BindTarget(material_id=material)


def test_bind_target_matches_the_current_binding() -> None:
    question, material = uuid4(), uuid4()
    assert BindTarget(question_id=question).matches(bound_question_id=question, bound_material_id=None)
    assert not BindTarget(question_id=question).matches(bound_question_id=None, bound_material_id=material)
    assert BindTarget(material_id=material).matches(bound_question_id=None, bound_material_id=material)
    assert not BindTarget(material_id=material).matches(bound_question_id=question, bound_material_id=None)
    # 新建材料永远是新落点。
    assert not BindTarget(new_material_members=(question,)).matches(
        bound_question_id=None, bound_material_id=material
    )


@pytest.mark.parametrize(
    ("content", "has_regions", "has_assets", "bare"),
    [
        pytest.param("", False, False, True, id="empty"),
        pytest.param("  \n", False, False, True, id="whitespace_only"),
        pytest.param("文言短文", False, False, False, id="has_content"),
        pytest.param("", True, False, False, id="has_regions"),
        pytest.param("", False, True, False, id="has_assets"),
    ],
)
def test_bare_material(content: str, has_regions: bool, has_assets: bool, bare: bool) -> None:
    assert is_bare_material(content=content, has_regions=has_regions, has_assets=has_assets) is bare
