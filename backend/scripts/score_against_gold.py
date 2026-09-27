"""10d 回归基准：把一次真实识题的落库结果按字段对照黄金集打分（docs/rebuild/10d §六，docs/rebuild/16）。

与 ``bench_08b.py`` 的分工：那个脚本自己调模型跑整条管道（需要 ``BENCH_MODEL_API_KEY``）；这个脚本**只读库**——
文档先经教师端正常上传、worker 正常识别（用租户里已配置的模型），再拿这里的指标对照
``docs/pdf_test/gold/<卷名>.json``。这样测到的就是教师真实会看到的结果，Key 也不需要离开数据库。

用法（在能连到库的环境里，例如 api 容器内）::

    python scripts/score_against_gold.py ../docs/pdf_test/gold            # 按卷名匹配最近一次上传
    python scripts/score_against_gold.py ../docs/pdf_test/gold --json out.json

指标（每卷一行）：

- **覆盖率**：黄金集的（节序号, 题号）在库里找得到的比例；
- **答案准确率**：选择题按字母集合、其它题按归一化文本比较（与 ``crossvalidate`` 同一口径）；
- **分值准确率**：只统计黄金集里有分值的题；
- **节学科**：节学科与黄金集一致的节数 / 黄金集的节数；
- **材料**：黄金集里每则材料的成员集合，在库里有一则成员集合完全相同的材料；
- **解析污染**：库里有多少道题的解析里含有某则黄金材料正文的开头；
- **标签**：词表外标签数（模型只能给词表编号，应恒为 0）；抽样题的标签准确率 = 命中黄金标签的 / 挂上的；
- **框线**：至少有 1 个 ``auto_*`` 框的题占比；**both_agree** 比例；
- **成本**：该文档全部用量的 ``cost_cny``；
- **待绑定**（10e）：该文档的待绑定图片数（``document_images``，三种状态都算——识题时产生的总数）；
- **空档误绑**（10e）：黄金集 ``looseImages`` 里的空档图，有几张被自动挂成了某道题的题图
  （同页、顶边相差 ≤ 1.5%，且不是教师从待绑定里绑上去的），应恒为 0。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import unicodedata
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any
from uuid import UUID

from sqlalchemy import func, select

from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionRegion,
    QuestionTag,
    QuestionTagSuggestion,
    Tag,
)
from jianti_adapters.db.models.billing import UsageRecord
from jianti_adapters.db.models.ingestion import Document, DocumentImage, DocumentSection, Page
from jianti_adapters.db.session import session_scope
from jianti_domains.enums import ExtractionAgreement, RegionPart, RegionSource
from jianti_domains.ingestion.crossvalidate import answer_letters
from jianti_domains.taxonomy import preset_tags, stage_from_grade

#: 黄金集里选择题的答案一律归一成纯字母；原卷没印选项的回忆题（2024 正式第 29 题「答案：C 选项」）``choice``
#: 为 false，但答案仍是字母——这类也按字母比，不让「选项」两个字算成答错。
_BARE_LETTERS = re.compile(r"[A-H]+")
_PUNCT = re.compile(r"""[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]]+""")


def _norm(text: str) -> str:
    return _PUNCT.sub("", unicodedata.normalize("NFKC", text).lower())


def _answer_matches(gold: str, actual: str, *, choice: bool) -> bool:
    """与交叉校验同一口径（``crossvalidate.answer_letters``）：选择题（或黄金答案本身是纯字母）只比选项字母，其余比归一化文本。"""
    if choice or _BARE_LETTERS.fullmatch(gold.strip()):
        return answer_letters(gold) == answer_letters(actual)
    return _norm(gold) == _norm(actual)


@dataclass
class PaperScore:
    paper: str
    document_id: str
    gold_questions: int
    found: int
    coverage: float
    answer_accuracy: float
    score_accuracy: float | None
    subject_accuracy: float
    materials_matched: str
    polluted_analyses: int
    out_of_vocabulary_tags: int
    tag_precision: float | None
    tags_applied: int
    tag_suggestions: int
    questions_with_boxes: float
    both_agree_ratio: float
    cost_cny: float
    # 合计行要按题/按标签合并计算（不是各卷比例的平均），所以把分子分母也带上。
    answers_ok: int
    answerable: int
    tag_samples: int
    tag_hits: int
    tag_proposed: int
    loose_images: int
    misbound_gap_images: int


def _ratio(numerator: int, denominator: int) -> float:
    return round(numerator / denominator, 4) if denominator else 0.0


async def score_paper(gold: dict[str, Any]) -> PaperScore:
    async with session_scope() as session:
        document = (
            await session.execute(
                select(Document)
                .where(Document.name == gold["document"])
                .order_by(Document.created_at.desc())
                .limit(1)
            )
        ).scalar_one()
        document_id: UUID = document.id
        sections = (
            (await session.execute(select(DocumentSection).where(DocumentSection.document_id == document_id)))
            .scalars()
            .all()
        )
        ordinal_by_section = {section.id: section.ordinal for section in sections}
        subject_by_ordinal = {section.ordinal: section.subject for section in sections}
        questions = (
            (await session.execute(select(Question).where(Question.document_id == document_id)))
            .scalars()
            .all()
        )
        by_key = {(ordinal_by_section.get(q.section_id), q.number): q for q in questions}
        question_ids = [q.id for q in questions]
        boxed = set(
            (
                await session.execute(
                    select(QuestionRegion.question_id).where(
                        QuestionRegion.question_id.in_(question_ids),
                        QuestionRegion.source.in_([RegionSource.AUTO_TEXT, RegionSource.AUTO_VISION]),
                        # 10e：「有框」只数题面框，答案区（part=answer）不算。
                        QuestionRegion.part == RegionPart.QUESTION,
                    )
                )
            ).scalars()
        )
        agreement_rows = (
            await session.execute(
                select(QuestionExtractionVariant.question_id, QuestionExtractionVariant.agreement).where(
                    QuestionExtractionVariant.question_id.in_(question_ids)
                )
            )
        ).all()
        agreements: dict[UUID, ExtractionAgreement] = {row[0]: row[1] for row in agreement_rows}
        suggestion_rows = (
            await session.execute(
                select(QuestionTagSuggestion.question_id, QuestionTagSuggestion.name).where(
                    QuestionTagSuggestion.question_id.in_(question_ids)
                )
            )
        ).all()
        tag_rows = (
            await session.execute(
                select(QuestionTag.question_id, Tag.name)
                .join(Tag, Tag.id == QuestionTag.tag_id)
                .where(QuestionTag.question_id.in_(question_ids))
            )
        ).all()
        loose_rows = (
            await session.execute(
                select(DocumentImage.bound_asset_id).where(DocumentImage.document_id == document_id)
            )
        ).all()
        asset_rows = (
            await session.execute(
                select(QuestionAsset.id, Page.page_number, QuestionAsset.bbox)
                .join(Page, Page.id == QuestionAsset.page_id)
                .where(QuestionAsset.question_id.in_(question_ids))
            )
        ).all()
        cost = (
            await session.execute(
                select(func.coalesce(func.sum(UsageRecord.cost_cny), 0)).where(
                    UsageRecord.document_id == document_id
                )
            )
        ).scalar_one()

    gold_questions = gold["questions"]
    found = [(g, by_key.get((g["section"], g["number"]))) for g in gold_questions]
    present = [(g, q) for g, q in found if q is not None]
    # 黄金集里 answer 为 null 的题（原卷答案只在图里、文字层无从核对）不计入答案准确率。
    answerable = [(g, q) for g, q in present if g.get("answer")]
    answers_ok = sum(
        1
        for g, q in answerable
        if _answer_matches(
            g.get("answer", ""),
            q.answer,
            choice=bool(g.get("choice", q.type.value in ("single", "multiple"))),
        )
    )
    scored = [(g, q) for g, q in present if g.get("score") is not None]
    scores_ok = sum(1 for g, q in scored if float(q.score) == float(g["score"]))

    gold_sections = gold.get("sections", [])
    subjects_ok = sum(1 for s in gold_sections if subject_by_ordinal.get(s["ordinal"]) == s.get("subject"))

    members_by_material: dict[UUID, set[tuple[int | None, str]]] = {}
    for q in questions:
        if q.material_id is not None:
            members_by_material.setdefault(q.material_id, set()).add(
                (ordinal_by_section.get(q.section_id), q.number)
            )
    actual_sets = list(members_by_material.values())
    gold_materials = gold.get("materials", [])
    matched = sum(
        1 for m in gold_materials if {(m["section"], number) for number in m["members"]} in actual_sets
    )
    prefixes = [_norm(m.get("contentPrefix", ""))[:12] for m in gold_materials if m.get("contentPrefix")]
    polluted = sum(
        1 for q in questions if any(bool(prefix) and prefix in _norm(q.analysis) for prefix in prefixes)
    )

    stage = stage_from_grade(gold.get("grade"))
    # 词表按库里这一节**实际**的学科取（黄金集可能不列某些节，如 2024 的考情段落）——模型只能从这一节学科的
    # 词表里选编号，所以「词表外」恒应为 0。
    vocab_by_ordinal: dict[int | None, set[str]] = {
        ordinal: set(preset_tags(subject, stage))
        for ordinal, subject in subject_by_ordinal.items()
        if subject
    }
    tags_by_question: dict[UUID, set[str]] = {}
    for question_id, name in tag_rows:
        tags_by_question.setdefault(question_id, set()).add(name)
    out_of_vocabulary = sum(
        1
        for q in questions
        for name in tags_by_question.get(q.id, set())
        if name not in vocab_by_ordinal.get(ordinal_by_section.get(q.section_id), set())
    )
    proposed_by_question: dict[UUID, set[str]] = {k: set(v) for k, v in tags_by_question.items()}
    for question_id, name in suggestion_rows:
        proposed_by_question.setdefault(question_id, set()).add(name)
    # 抽样题上模型给出的全部标签（直接挂上的 + AI 建议）里，落在可接受集合内的比例。
    sampled = [(g, q) for g, q in present if g.get("tags")]
    attached = sum(len(proposed_by_question.get(q.id, set())) for _, q in sampled)
    hit = sum(len(proposed_by_question.get(q.id, set()) & set(g["tags"])) for g, q in sampled)
    applied_total = sum(len(names) for names in tags_by_question.values())

    both_agree = sum(1 for q in questions if agreements.get(q.id) is ExtractionAgreement.BOTH_AGREE)
    # 教师从待绑定里绑上去的图不算误绑——那正是 10e 要的结果。
    taught = {row[0] for row in loose_rows if row[0] is not None}
    misbound = sum(
        1
        for gap in gold.get("looseImages", [])
        if any(
            page_number == gap["page"]
            and abs(float((bbox or {}).get("y", -100)) - float(gap["y"])) <= 1.5
            and asset_id not in taught
            for asset_id, page_number, bbox in asset_rows
        )
    )
    return PaperScore(
        paper=gold["document"],
        document_id=str(document_id),
        gold_questions=len(gold_questions),
        found=len(present),
        coverage=_ratio(len(present), len(gold_questions)),
        answer_accuracy=_ratio(answers_ok, len(answerable)),
        score_accuracy=_ratio(scores_ok, len(scored)) if scored else None,
        subject_accuracy=_ratio(subjects_ok, len(gold_sections)),
        materials_matched=f"{matched}/{len(gold_materials)}",
        polluted_analyses=polluted,
        out_of_vocabulary_tags=out_of_vocabulary,
        tag_precision=_ratio(hit, attached) if attached else None,
        tags_applied=applied_total,
        tag_suggestions=len(suggestion_rows),
        questions_with_boxes=_ratio(sum(1 for q in questions if q.id in boxed), len(questions)),
        both_agree_ratio=_ratio(both_agree, len(questions)),
        cost_cny=float(cost),
        answers_ok=answers_ok,
        answerable=len(answerable),
        tag_samples=len(sampled),
        tag_hits=hit,
        tag_proposed=attached,
        loose_images=len(loose_rows),
        misbound_gap_images=misbound,
    )


def _pct(value: float | None) -> str:
    return "—" if value is None else f"{value * 100:.1f}%"


def _row(score: PaperScore) -> str:
    pct = _pct
    return (
        f"| {score.paper} | {score.found}/{score.gold_questions} ({pct(score.coverage)}) "
        f"| {pct(score.answer_accuracy)} | {pct(score.score_accuracy)} | {pct(score.subject_accuracy)} "
        f"| {score.materials_matched} "
        f"| {score.polluted_analyses} | {score.out_of_vocabulary_tags} "
        f"| {pct(score.tag_precision)}（挂 {score.tags_applied} / 建议 {score.tag_suggestions}） "
        f"| {pct(score.questions_with_boxes)} | {pct(score.both_agree_ratio)} "
        f"| {score.loose_images} | {score.misbound_gap_images} | ¥{score.cost_cny:.4f} |"
    )


def _total_row(scores: list[PaperScore]) -> str:
    """合计：覆盖、答案、标签都按题（标签按条）合并，验收口径「抽样 50 题标签准确率」看的就是这一行。"""
    found = sum(s.found for s in scores)
    gold = sum(s.gold_questions for s in scores)
    answers_ok = sum(s.answers_ok for s in scores)
    answerable = sum(s.answerable for s in scores)
    hits = sum(s.tag_hits for s in scores)
    proposed = sum(s.tag_proposed for s in scores)
    samples = sum(s.tag_samples for s in scores)
    return (
        f"| **合计** | {found}/{gold} ({_pct(_ratio(found, gold))}) "
        f"| {answers_ok}/{answerable} ({_pct(_ratio(answers_ok, answerable))}) | | | "
        f"| {sum(s.polluted_analyses for s in scores)} | {sum(s.out_of_vocabulary_tags for s in scores)} "
        f"| {hits}/{proposed} ({_pct(_ratio(hits, proposed) if proposed else None)}，抽样 {samples} 题) "
        f"| | | {sum(s.loose_images for s in scores)} | {sum(s.misbound_gap_images for s in scores)} "
        f"| ¥{sum(s.cost_cny for s in scores):.4f} |"
    )


_HEADER = (
    "| 试卷 | 覆盖 | 答案 | 分值 | 节学科 | 材料 | 解析污染 | 词表外标签 "
    "| 标签准确率 | 有框 | both_agree | 待绑定 | 空档误绑 | 成本 |"
)


def _load_gold(gold_dir: Path) -> list[dict[str, Any]]:
    return [json.loads(path.read_text(encoding="utf-8")) for path in sorted(gold_dir.glob("*.json"))]


async def main(gold_dir: Path, json_out: Path | None) -> int:
    scores = [await score_paper(gold) for gold in _load_gold(gold_dir)]
    print(_HEADER)
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for score in scores:
        print(_row(score))
    print(_total_row(scores))
    if json_out is not None:
        _write_json(json_out, [asdict(s) for s in scores])
    return 0


def _write_json(path: Path, payload: list[dict[str, Any]]) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("gold_dir", type=Path)
    parser.add_argument("--json", dest="json_out", type=Path)
    args = parser.parse_args()
    raise SystemExit(asyncio.run(main(args.gold_dir, args.json_out)))
