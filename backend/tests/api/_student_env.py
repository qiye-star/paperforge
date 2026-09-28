"""学生端 api 测试（``test_student_answering`` / ``test_student_images``）共用的造数据辅助。

直接往库里写一份已布置的作业（``assignments`` + ``assignment_classes`` + ``assignment_items`` 快照 +
每名学生一份 ``submissions``），不经 ``POST /assignments``：布置流程的快照取数由 ``test_assignments.py``
覆盖，这里要的是**可控**的题型组合与标准答案。快照形状照 ``jianti_adapters.teaching.snapshots`` 的说明
（camelCase，含答案 / 解析 / 答案图）。

题目（``QUESTIONS``）：单选（答案 B，带题图 + 答案图）、多选（答案 A,C）、填空（答案 3）、
解答题（有标准答案）——``SECRETS`` 是每一题的答案 / 解析 / 答案图 key，作答视图的响应体里一个都不能出现。
"""

from __future__ import annotations

import io
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from PIL import Image
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from jianti_adapters.db.enums import AnswerMode, AssignmentStatus, SubmissionStatus
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    Submission,
    TeachingClass,
)
from tests.api.conftest import SeededStudent, SeededTeacher

SessionFactory = async_sessionmaker[AsyncSession]

DOCUMENT_ID = uuid4()


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def jpeg(size: tuple[int, int] = (40, 30)) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", size, (200, 100, 50)).save(buffer, format="JPEG")
    return buffer.getvalue()


@dataclass(frozen=True, slots=True)
class Q:
    id: UUID
    type: str
    answer: str | None
    analysis: str
    max_score: Decimal
    answer_status: str = "present"
    options: tuple[str, ...] = ()


SINGLE = Q(uuid4(), "single", "B", "单选解析：只有乙满足条件", Decimal("4"), options=("A", "B", "C", "D"))
MULTIPLE = Q(uuid4(), "multiple", "A,C", "多选解析：甲丙都对", Decimal("4"), options=("A", "B", "C", "D"))
FILL = Q(uuid4(), "fill", "3", "填空解析：一加二等于三", Decimal("4"))
SOLVE = Q(uuid4(), "answer", "x = 2（标准解答）", "解答解析：移项合并得解", Decimal("10"))
MISSING_FILL = Q(uuid4(), "fill", None, "", Decimal("2"), answer_status="missing")

QUESTIONS: tuple[Q, ...] = (SINGLE, MULTIPLE, FILL, SOLVE)

QUESTION_ASSET_KEY = f"documents/{DOCUMENT_ID}/crops/{SINGLE.id}/{uuid4()}.jpg"
ANSWER_ASSET_KEY = f"documents/{DOCUMENT_ID}/crops/{SINGLE.id}/{uuid4()}.jpg"
MATERIAL_ASSET_KEY = f"documents/{DOCUMENT_ID}/crops/{uuid4()}/{uuid4()}.jpg"
MATERIAL_CONTENT = "阅读材料：甲乙丙丁四人比赛"

#: 作答视图里绝不能出现的字符串：答案原文、解析原文、答案图 key。
SECRETS: tuple[str, ...] = (
    "单选解析",
    "多选解析",
    "填空解析",
    "x = 2（标准解答）",
    "解答解析",
    ANSWER_ASSET_KEY,
    '"answerStatus"',
    '"analysis"',
)


def snapshot(question: Q, number: int) -> dict[str, Any]:
    assets: list[dict[str, Any]] = []
    material: dict[str, Any] | None = None
    if question is SINGLE:
        assets = [
            {"role": "question", "optionKey": None, "key": QUESTION_ASSET_KEY, "width": 800, "height": 600},
            {"role": "answer", "optionKey": None, "key": ANSWER_ASSET_KEY, "width": 400, "height": 300},
        ]
        material = {
            "id": str(uuid4()),
            "title": "阅读材料（第 1 题）",
            "content": MATERIAL_CONTENT,
            "assets": [{"key": MATERIAL_ASSET_KEY, "width": 500, "height": 400}],
        }
    return {
        "number": str(number),
        "type": question.type,
        "stem": f"第 {number} 题题干",
        "options": [{"key": key, "content": f"选项{key}"} for key in question.options],
        "answer": question.answer,
        "analysis": question.analysis,
        "answerStatus": question.answer_status,
        "tags": ["方程"],
        "sectionId": "choice",
        "assets": assets,
        "material": material,
    }


@dataclass(frozen=True, slots=True)
class Homework:
    assignment_id: UUID
    submission_id: UUID
    #: ``seeded_second_student`` 在同一份作业里的提交（``with_second_student=True`` 时）。
    other_submission_id: UUID | None
    class_id: UUID


async def make_homework(
    session_factory: SessionFactory,
    teacher: SeededTeacher,
    student: SeededStudent,
    klass: TeachingClass,
    *,
    questions: tuple[Q, ...] = QUESTIONS,
    answer_mode: AnswerMode = AnswerMode.BOTH,
    due_at: datetime | None = None,
    status: AssignmentStatus = AssignmentStatus.ACTIVE,
    partial_credit_multiple: bool = False,
    second_student: SeededStudent | None = None,
    title: str = "第三单元作业",
    created_at: datetime | None = None,
) -> Homework:
    tenant_id = teacher.home_tenant.id
    async with session_factory() as session:
        extra: dict[str, Any] = {} if created_at is None else {"created_at": created_at}
        assignment = Assignment(
            tenant_id=tenant_id,
            paper_id=uuid4(),
            title=title,
            assignment_code=uuid4().hex[:8].upper(),
            status=status,
            answer_mode=answer_mode,
            due_at=due_at,
            total_score=sum((q.max_score for q in questions), Decimal("0")),
            partial_credit_multiple=partial_credit_multiple,
            created_by=teacher.user.id,
            **extra,
        )
        session.add(assignment)
        await session.flush()
        session.add(AssignmentClass(tenant_id=tenant_id, assignment_id=assignment.id, class_id=klass.id))
        for position, question in enumerate(questions):
            session.add(
                AssignmentItem(
                    tenant_id=tenant_id,
                    assignment_id=assignment.id,
                    question_id=question.id,
                    position=position,
                    max_score=question.max_score,
                    snapshot=snapshot(question, position + 1),
                )
            )
        submission = Submission(
            tenant_id=tenant_id,
            assignment_id=assignment.id,
            class_id=klass.id,
            student_id=student.student.id,
            status=SubmissionStatus.ASSIGNED,
        )
        session.add(submission)
        other_id: UUID | None = None
        if second_student is not None:
            other = Submission(
                tenant_id=tenant_id,
                assignment_id=assignment.id,
                class_id=klass.id,
                student_id=second_student.student.id,
                status=SubmissionStatus.ASSIGNED,
            )
            session.add(other)
            await session.flush()
            other_id = other.id
        await session.commit()
        return Homework(
            assignment_id=assignment.id,
            submission_id=submission.id,
            other_submission_id=other_id,
            class_id=klass.id,
        )


async def add_to_class(session_factory: SessionFactory, klass: TeachingClass, student: SeededStudent) -> None:
    async with session_factory() as session:
        session.add(ClassStudent(tenant_id=klass.tenant_id, class_id=klass.id, student_id=student.student.id))
        await session.commit()
