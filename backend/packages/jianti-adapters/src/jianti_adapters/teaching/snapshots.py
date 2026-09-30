"""作业题目快照：布置时取数、学生视图剥离、题图签名（docs/plan/13 R18，§4.4）。

``assignment_items.snapshot`` 是布置时刻的题目副本——题库里的原题之后再改，已布置的作业
不受影响。形状（camelCase，JSONB 原样存）::

    {number, type, stem, options: [{key, content}], answer, analysis, answerStatus, tags: [name],
     sectionId, assets: [{role, optionKey, key, width, height}],
     material: {id, title, content, assets: [{key, width, height}]} | null}

取数复用组卷打印的 ``papers.print_repository.load_print_rows``（题干、选项、答案、解析、
``answer_status``、题图、材料一次取齐），再补一条标签查询。三处与打印一致、刻意不按
``paper_items.position`` 原样排：

- **题序 = 卷面题序**：条目按试卷设置的板块顺序分桶（不认识的板块归入第一个，
  ``resolve_section``），桶内按 ``position``；``number`` 是连续的卷面题号（``"1"`` 起），
  与打印的 ``buildPaperSheetModel`` 同一个算法——学生拿到的题号必须与教师手里的纸质卷一致。
  ``assignment_items.position`` 就是这个序号减 1。
- **材料标题**：``question_materials`` 没有标题列，取打印卷上的「阅读材料（第 x～y 题）」
  （相邻同材料小题为一组）。
- **题图 key 是题目自己的 key**，不复制对象：``assignment_items.question_id`` RESTRICT
  让题删不掉，图也就不会被回收。

``max_score = paper_items.score > 0 ? score : 1``（旧 ``lib/school-workflow.ts``）：
0 分题布置后按 1 分计，不然得分率的分母是 0。

学生视图（``strip_snapshot_for_student``）用**白名单**产出 ``StudentQuestionOut`` 的字段
——快照以后加了什么新字段，默认也不会漏给学生。签名（``sign_snapshot_assets``）只在剥离
之后做：学生视图里连一条答案图的 URL 都签不出来。
"""

from __future__ import annotations

import asyncio
import copy
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Final
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.models.bank import QuestionTag, Tag
from jianti_adapters.db.models.ingestion import Document
from jianti_adapters.papers.print_repository import load_print_rows
from jianti_adapters.papers.repository import paper_settings
from jianti_core.errors import InvalidStorageKeyError
from jianti_domains.enums import AnswerStatus, AssetRole, QuestionType
from jianti_domains.papers.print_view import PrintAsset, PrintItem, PrintMaterial
from jianti_domains.papers.settings import resolve_section
from jianti_domains.ports import StoragePort
from jianti_domains.storage_keys import Bucket, DocumentKey, bucket_for, parse_key

#: 卷面 0 分的题布置后的满分（旧系统 ``maxScore = score > 0 ? score : 1``）。
ZERO_SCORE_MAX: Final = Decimal(1)


@dataclass(frozen=True, slots=True)
class AssignmentItemDraft:
    """一道待写入 ``assignment_items`` 的题。``position`` 0 起，等于卷面题号减 1。"""

    question_id: UUID
    position: int
    max_score: Decimal
    snapshot: dict[str, Any]

    @property
    def number(self) -> str:
        return str(self.snapshot["number"])

    @property
    def question_type(self) -> QuestionType:
        return QuestionType(self.snapshot["type"])

    @property
    def answer_status(self) -> AnswerStatus:
        return AnswerStatus(self.snapshot["answerStatus"])


def item_max_score(paper_score: Decimal) -> Decimal:
    return paper_score if paper_score > 0 else ZERO_SCORE_MAX


def material_title(start_number: int, end_number: int) -> str:
    """与打印卷 ``materialHeading`` 逐字一致。"""
    if start_number == end_number:
        return f"阅读材料（第 {start_number} 题）"
    return f"阅读材料（第 {start_number}～{end_number} 题）"


def _asset_snapshot(asset: PrintAsset) -> dict[str, Any]:
    return {
        "role": asset.role.value,
        "optionKey": asset.option_key,
        "key": asset.storage_key,
        "width": asset.width,
        "height": asset.height,
    }


def _material_asset_snapshot(asset: PrintAsset) -> dict[str, Any]:
    # 材料图没有 role / optionKey（``print_repository`` 只填了占位值），不进快照。
    return {"key": asset.storage_key, "width": asset.width, "height": asset.height}


async def _load_tags(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> dict[UUID, list[str]]:
    """一批题的标签名（按名字排序，快照稳定）。一条查询。"""
    if not question_ids:
        return {}
    rows = await session.execute(
        select(QuestionTag.question_id, Tag.name)
        .join(Tag, Tag.id == QuestionTag.tag_id)
        .where(
            QuestionTag.tenant_id.in_(readable_tenant_ids(tenant_id)),
            QuestionTag.question_id.in_(list(question_ids)),
        )
        .order_by(QuestionTag.question_id, Tag.name)
    )
    tags: dict[UUID, list[str]] = {}
    for question_id, name in rows.all():
        tags.setdefault(question_id, []).append(name)
    return tags


def _ordered(
    items: Sequence[PrintItem], section_ids: Sequence[str], resolve: Callable[[str], str]
) -> list[tuple[str, PrintItem]]:
    """按板块顺序分桶、桶内保持 ``position`` 序（``items`` 已经是 ``position`` 升序）。"""
    buckets: dict[str, list[PrintItem]] = {section_id: [] for section_id in section_ids}
    for item in items:
        buckets[resolve(item.section_id)].append(item)
    return [(section_id, item) for section_id in section_ids for item in buckets[section_id]]


def _material_titles(ordered: Sequence[tuple[str, PrintItem]]) -> dict[int, str]:
    """下标 → 材料标题：相邻且同一材料的小题为一组，标题写这一组的起止题号。"""
    titles: dict[int, str] = {}
    index = 0
    while index < len(ordered):
        material_id = ordered[index][1].material_id
        end = index + 1
        if material_id is not None:
            while end < len(ordered) and ordered[end][1].material_id == material_id:
                end += 1
            title = material_title(index + 1, end)
            for member in range(index, end):
                titles[member] = title
        index = end
    return titles


async def build_assignment_items(
    session: AsyncSession, *, tenant_id: UUID, paper_id: UUID
) -> list[AssignmentItemDraft]:
    """一份试卷的全部作业题目（含答案的完整快照），卷面题序。不存在 / 跨租户 → ``NotFoundError``。

    查询条数固定：``load_print_rows`` 的 4~6 条 + 标签 1 条。空卷返回空列表（由调用方决定 422 与否）。
    """
    record, items, materials = await load_print_rows(session, tenant_id=tenant_id, paper_id=paper_id)
    settings = paper_settings(record.paper)
    section_ids = [section.id for section in settings.sections]
    ordered = _ordered(items, section_ids, lambda section_id: resolve_section(section_id, settings))
    titles = _material_titles(ordered)
    material_by_id: dict[UUID, PrintMaterial] = {material.id: material for material in materials}
    tags = await _load_tags(session, tenant_id=tenant_id, question_ids=[item.question_id for item in items])

    drafts: list[AssignmentItemDraft] = []
    for position, (section_id, item) in enumerate(ordered):
        material = material_by_id.get(item.material_id) if item.material_id is not None else None
        snapshot: dict[str, Any] = {
            "number": str(position + 1),
            "type": item.type.value,
            "stem": item.stem,
            "options": [{"key": key, "content": content} for key, content in item.options],
            "answer": item.answer,
            "analysis": item.analysis,
            "answerStatus": item.answer_status.value,
            "tags": list(tags.get(item.question_id, ())),
            "sectionId": section_id,
            "assets": [_asset_snapshot(asset) for asset in item.assets],
            "material": (
                None
                if material is None
                else {
                    "id": str(material.id),
                    "title": titles[position],
                    "content": material.content,
                    "assets": [_material_asset_snapshot(asset) for asset in material.assets],
                }
            ),
        }
        drafts.append(
            AssignmentItemDraft(
                question_id=item.question_id,
                position=position,
                max_score=item_max_score(item.score),
                snapshot=snapshot,
            )
        )
    return drafts


def _project(value: Any, fields: Sequence[str]) -> dict[str, Any]:
    """一个嵌套对象投影到固定键（缺的键给 ``None``）。快照是 JSONB，元素不是字典（脏数据）时当作空对象。"""
    source = value if isinstance(value, Mapping) else {}
    return {field: copy.deepcopy(source.get(field)) for field in fields}


def _items(value: Any) -> list[Any]:
    return list(value) if isinstance(value, list | tuple) else []


#: 学生视图里嵌套对象各自的白名单（``StudentQuestionOut``，§4.1）。签名之后 ``key`` 会换成 ``url``。
_STUDENT_OPTION_FIELDS: Final = ("key", "content")
_STUDENT_ASSET_FIELDS: Final = ("role", "optionKey", "key", "width", "height")
_STUDENT_MATERIAL_ASSET_FIELDS: Final = ("key", "width", "height")


def strip_snapshot_for_student(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """学生作答视图（``StudentQuestionOut`` 的字段，白名单）：去掉 ``answer``/``analysis``/``answerStatus``、
    ``role = answer`` 的题图、``tags``/``sectionId`` 与材料 id。返回新字典，输入不被修改。

    白名单一直投影到嵌套的每一项：选项只留 ``{key, content}``、题图只留
    ``{role, optionKey, key, width, height}``、材料只留 ``{title, content, assets}``、材料图只留
    ``{key, width, height}``——快照里某个选项哪天多了一个 ``correct`` 之类的字段，也不会整块拷给学生。
    """
    material = snapshot.get("material")
    return {
        "number": snapshot.get("number"),
        "type": snapshot.get("type"),
        "stem": snapshot.get("stem"),
        "options": [_project(option, _STUDENT_OPTION_FIELDS) for option in _items(snapshot.get("options"))],
        "assets": [
            _project(asset, _STUDENT_ASSET_FIELDS)
            for asset in _items(snapshot.get("assets"))
            if isinstance(asset, Mapping) and asset.get("role") != AssetRole.ANSWER.value
        ],
        "material": (
            None
            if not isinstance(material, Mapping) or not material
            else {
                "title": material.get("title"),
                "content": material.get("content"),
                "assets": [
                    _project(asset, _STUDENT_MATERIAL_ASSET_FIELDS)
                    for asset in _items(material.get("assets"))
                ],
            }
        ),
    }


def result_snapshot_for_student(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """学生成绩页的题目（发布之后才用，``getMyResult``）：作答视图的白名单再加 ``answer``/``analysis`` 与
    ``role = answer`` 的题图。无标准答案的题（``answerStatus = missing``）不给答案、也不给答案图——那道题
    的「答案」是识题时就缺的，给出来的只可能是脏数据。``tags``/``sectionId``/材料 id 仍不给。
    """
    missing = snapshot.get("answerStatus") == AnswerStatus.MISSING.value
    projected = strip_snapshot_for_student(snapshot)
    projected["assets"] = [
        _project(asset, _STUDENT_ASSET_FIELDS)
        for asset in _items(snapshot.get("assets"))
        if isinstance(asset, Mapping) and not (missing and asset.get("role") == AssetRole.ANSWER.value)
    ]
    projected["answer"] = None if missing else snapshot.get("answer")
    projected["analysis"] = snapshot.get("analysis")
    return projected


def _document_key(key: str) -> DocumentKey | None:
    """不是文档对象的 key、或 key 语法不合法（都是脏数据）返回 ``None``，调用方丢掉这张图，不签。"""
    try:
        parsed = parse_key(key)
    except InvalidStorageKeyError:
        return None
    return parsed if isinstance(parsed, DocumentKey) else None


def _snapshot_keys(snapshot: Mapping[str, Any]) -> list[str]:
    keys = [asset.get("key") for asset in _items(snapshot.get("assets")) if isinstance(asset, Mapping)]
    material = snapshot.get("material")
    if isinstance(material, Mapping):
        keys.extend(
            asset.get("key") for asset in _items(material.get("assets")) if isinstance(asset, Mapping)
        )
    return [key for key in keys if isinstance(key, str)]


async def load_document_tenants(
    session: AsyncSession, *, tenant_id: UUID, snapshots: Iterable[Mapping[str, Any]]
) -> dict[UUID, UUID]:
    """快照里的图各自属于哪个租户的文档（``{document_id: tenant_id}``），供 ``sign_snapshot_assets`` 选桶。

    docs/plan/14 A5：公共题库的题进卷 / 进练习之后，快照里会有平台租户的对象（公开桶）。只认本租户与平台租户
    （``readable_tenant_ids``）；查不到的文档由 ``sign_snapshot_assets`` 按本租户处理（与 14 之前一致）。一
    条查询，
    没有图时零条。
    """
    document_ids: set[UUID] = set()
    for snapshot in snapshots:
        for key in _snapshot_keys(snapshot):
            parsed = _document_key(key)
            if parsed is not None:
                document_ids.add(parsed.document_id)
    if not document_ids:
        return {}
    rows = await session.execute(
        select(Document.id, Document.tenant_id).where(
            Document.id.in_(list(document_ids)), Document.tenant_id.in_(readable_tenant_ids(tenant_id))
        )
    )
    return {document_id: owner for document_id, owner in rows.all()}


async def sign_snapshot_assets(
    store: StoragePort,
    snapshot: Mapping[str, Any],
    *,
    expires: int,
    tenant_id: UUID,
    document_tenants: Mapping[UUID, UUID] | None = None,
) -> dict[str, Any]:
    """把快照（完整或剥离后的都行）里每张图的 ``key`` 换成预签名 ``url``，题图与材料图都换。

    学生本身无权读 ``documents/`` 前缀（``files_acl``），所以学生看题不走 ``/files/url``：调用方先按提交归属
    校验，再用这里签名——签名只是本地 SigV4 计算，``asyncio.gather`` 并发算完。返回新字典，输入不被修改。

    桶用 ``bucket_for``：按图所在文档的租户（``document_tenants``，``load_document_tenants`` 取；缺省 / 查不
    到按
    ``tenant_id``）——平台租户的对象在公开桶，其余在私有文档桶。
    """
    owners = document_tenants or {}
    signed = copy.deepcopy(dict(snapshot))
    groups: list[list[dict[str, Any]]] = [signed.get("assets") or []]
    material = signed.get("material")
    if material:
        groups.append(material.get("assets") or [])

    targets: list[tuple[dict[str, Any], str, Bucket]] = []
    for group in groups:
        kept: list[dict[str, Any]] = []
        for asset in group:
            key = asset.get("key")
            if not isinstance(key, str):
                continue
            parsed = _document_key(key)
            if parsed is None:
                continue
            kept.append(asset)
            targets.append(
                (asset, key, bucket_for(parsed, tenant_id=owners.get(parsed.document_id, tenant_id)))
            )
        group[:] = kept

    urls = await asyncio.gather(
        *(store.presigned_get(key, bucket=bucket, expires=expires) for _, key, bucket in targets)
    )
    for (asset, _, _), url in zip(targets, urls, strict=True):
        del asset["key"]
        asset["url"] = url
    return signed


@dataclass(frozen=True, slots=True)
class SnapshotSigner:
    """一次响应里签快照图用的上下文：存储 + 调用方租户 + 这批快照的 ``{document_id: tenant_id}``。

    出参组装函数只拿到它（而不是 session），签名时按文档租户选桶（平台公共题在公开桶）。
    """

    store: StoragePort
    tenant_id: UUID
    document_tenants: Mapping[UUID, UUID]

    async def sign(self, snapshot: Mapping[str, Any], *, expires: int) -> dict[str, Any]:
        return await sign_snapshot_assets(
            self.store,
            snapshot,
            expires=expires,
            tenant_id=self.tenant_id,
            document_tenants=self.document_tenants,
        )


async def snapshot_signer(
    session: AsyncSession, store: StoragePort, *, tenant_id: UUID, snapshots: Iterable[Mapping[str, Any]]
) -> SnapshotSigner:
    """为这批快照建一个 ``SnapshotSigner``（``load_document_tenants`` 一条查询）。"""
    return SnapshotSigner(
        store=store,
        tenant_id=tenant_id,
        document_tenants=await load_document_tenants(session, tenant_id=tenant_id, snapshots=snapshots),
    )


__all__ = [
    "ZERO_SCORE_MAX",
    "AssignmentItemDraft",
    "SnapshotSigner",
    "build_assignment_items",
    "item_max_score",
    "load_document_tenants",
    "material_title",
    "result_snapshot_for_student",
    "sign_snapshot_assets",
    "snapshot_signer",
    "strip_snapshot_for_student",
]
