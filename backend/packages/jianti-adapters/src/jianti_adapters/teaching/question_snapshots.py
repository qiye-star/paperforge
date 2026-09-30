"""题库里的题（不经试卷）→ 与作业快照同形的字典（docs/plan/13 Task 8：自主练习、错题本）。

作业的题来自布置时刻的快照（``snapshots.build_assignment_items``）；练习与错题本的题直接读题库当前内容。
两边产出**同一个形状**（``snapshots`` 模块 docstring 里的那份），于是学生视图一律经 T4 的
``strip_snapshot_for_student``（白名单剥离）与 ``sign_snapshot_assets``（换预签名 URL）——不另写一套剥离。

- ``number``：练习 / 错题本里的顺序号（``"1"`` 起），不是原卷题号——学生面前的是一组新题；
- 材料标题照打印卷的写法按这个顺序号给（``material_title(n, n)``）；
- 题图与材料图用组卷打印的 ``load_question_assets`` / ``load_materials``（``crop_key`` 优先、同一排序）。

``reveal_snapshot_for_student``：错题本与交卷后的视图——剥离后再补 ``answer``/``analysis`` 与答案图；无标准答案
（``answer_status = missing``）的题 ``answer`` 为 ``None``、也不带答案图（同作业结果页的规则）。
"""

from __future__ import annotations

import copy
from collections.abc import Mapping, Sequence
from typing import Any
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.bank.visibility import readable_tenant_ids
from jianti_adapters.db.models.bank import Question
from jianti_adapters.papers.print_repository import load_materials, load_question_assets
from jianti_adapters.teaching.snapshots import material_title, strip_snapshot_for_student
from jianti_domains.enums import AnswerStatus, AssetRole, QuestionType


async def load_question_snapshots(
    session: AsyncSession, *, tenant_id: UUID, question_ids: Sequence[UUID]
) -> list[tuple[UUID, dict[str, Any]]]:
    """按 ``question_ids`` 的顺序返回 ``(question_id, 完整快照)``；找不到（或不属于本租户 / 平台租户）的题跳
    过。

    调用方负责「这些题这名学生能不能看」（练习可见集合 / 自己的错题本）；这里只按 ``readable_tenant_ids``
    取数（docs/plan/14 A5，R5：练习池里有平台公共题，错题本里有从作业进来的平台题，下架后错题本照常能看）。
    查询条数固定：题 1 + 题图 1，有材料时再加材料正文 / 材料图各 1。
    """
    ids = list(dict.fromkeys(question_ids))
    if not ids:
        return []
    rows = await session.execute(
        select(Question).where(Question.tenant_id.in_(readable_tenant_ids(tenant_id)), Question.id.in_(ids))
    )
    questions = {question.id: question for question in rows.scalars()}
    assets = await load_question_assets(session, tenant_id=tenant_id, question_ids=list(questions))
    materials = await load_materials(
        session,
        tenant_id=tenant_id,
        material_ids=[q.material_id for q in questions.values() if q.material_id is not None],
    )

    snapshots: list[tuple[UUID, dict[str, Any]]] = []
    for question_id in ids:
        question = questions.get(question_id)
        if question is None:
            continue
        number = len(snapshots) + 1
        material = materials.get(question.material_id) if question.material_id is not None else None
        snapshots.append(
            (
                question.id,
                {
                    "number": str(number),
                    "type": QuestionType(question.type).value,
                    "stem": question.stem,
                    "options": [
                        {"key": str(option.get("key", "")), "content": str(option.get("content", ""))}
                        for option in question.options or ()
                    ],
                    "answer": question.answer,
                    "analysis": question.analysis,
                    "answerStatus": AnswerStatus(question.answer_status).value,
                    "assets": [
                        {
                            "role": AssetRole(asset.role).value,
                            "optionKey": asset.option_key,
                            "key": asset.storage_key,
                            "width": asset.width,
                            "height": asset.height,
                        }
                        for asset in assets.get(question.id, ())
                    ],
                    "material": (
                        None
                        if material is None
                        else {
                            "id": str(material.id),
                            "title": material_title(number, number),
                            "content": material.content,
                            "assets": [
                                {"key": asset.storage_key, "width": asset.width, "height": asset.height}
                                for asset in material.assets
                            ],
                        }
                    ),
                },
            )
        )
    return snapshots


def reveal_snapshot_for_student(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """学生已经可以看答案时的视图：剥离视图 + ``answer``/``analysis`` + 答案图（排在题图之后）。

    无标准答案的题 ``answer = None``。返回新字典，输入不被修改。
    """
    revealed = strip_snapshot_for_student(snapshot)
    missing = snapshot.get("answerStatus") == AnswerStatus.MISSING.value
    revealed["answer"] = None if missing else snapshot.get("answer")
    revealed["analysis"] = snapshot.get("analysis") or None
    if not missing:
        revealed["assets"].extend(
            copy.deepcopy(dict(asset))
            for asset in snapshot.get("assets") or ()
            if asset.get("role") == AssetRole.ANSWER.value
        )
    return revealed


__all__ = ["load_question_snapshots", "reveal_snapshot_for_student"]
