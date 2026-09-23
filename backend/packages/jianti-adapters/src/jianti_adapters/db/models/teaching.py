"""teaching：班级、学生、作业、提交与批改。移植自 db/schema.ts 的 teaching_classes /
students / class_students / assignments / assignment_classes / assignment_items /
submissions / submission_scores（docs/rebuild/04 §2.5）。

class_teachers / submission_answers / grading_runs / mistake_book / practice_sessions
是新表，字段清单是 13/14 阶段设计前的最小可用集合（docs/rebuild/04 §2.5 原文：
「新增学生作答域」），本阶段只建列，不产生这些新状态机的行——13 阶段据实际需要扩展列，
不改列的已有语义。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import ForeignKey, Index, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    AnswerMode,
    AssignmentStatus,
    ClassTeacherRole,
    ExtractionRunStatus,
    GradedBy,
    SubmissionStatus,
)
from jianti_adapters.db.mixins import TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import SCORE, TEXT_ARRAY, enum_col
from jianti_core.time import now


class TeachingClass(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    __tablename__ = "teaching_classes"

    name: Mapped[str]
    grade: Mapped[str]
    subject: Mapped[str] = mapped_column(default="数学")
    school_year: Mapped[str]
    archived: Mapped[bool] = mapped_column(default=False)
    #: 新增：班主任。删除该用户不影响班级本身，只是失去班主任归属。
    head_teacher_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))

    __table_args__ = (
        UniqueConstraint("tenant_id", "school_year", "name"),
        Index("ix_teaching_classes_tenant_id_archived_updated_at", "tenant_id", "archived", "updated_at"),
    )


class ClassTeacher(TenantScoped, Base):
    """新表：多教师任教同一班级（docs/rebuild/04 §2.5）。班级或教师任一方被删，

    这条任教关系本身也失去意义，两侧都 CASCADE。
    """

    __tablename__ = "class_teachers"

    class_id: Mapped[UUID] = mapped_column(
        ForeignKey("teaching_classes.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    role: Mapped[ClassTeacherRole] = mapped_column(
        enum_col(ClassTeacherRole, "class_teachers_role"), default=ClassTeacherRole.LEAD
    )

    __table_args__ = (Index("ix_class_teachers_user_id", "user_id"),)


class Student(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    __tablename__ = "students"

    student_no: Mapped[str]
    name: Mapped[str]
    #: 新增：关联的 Casdoor 账号，学生本人登录后可见自己的作业——可空，因为很多学生
    #: 只是花名册里的一条记录，未必有账号（决策 5 允许拍照上传，不强制在线账号）。
    user_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))

    __table_args__ = (
        UniqueConstraint("tenant_id", "student_no"),
        Index("ix_students_tenant_id_name", "tenant_id", "name"),
    )


class ClassStudent(TenantScoped, Base):
    """在班学生不能直接删（``student_id`` RESTRICT，docs/rebuild/04 §4.4）——

    要退班必须先从这张表里移除这条关系。
    """

    __tablename__ = "class_students"

    class_id: Mapped[UUID] = mapped_column(
        ForeignKey("teaching_classes.id", ondelete="CASCADE"), primary_key=True
    )
    student_id: Mapped[UUID] = mapped_column(
        ForeignKey("students.id", ondelete="RESTRICT"), primary_key=True
    )
    seat_number: Mapped[str | None]
    joined_at: Mapped[datetime] = mapped_column(default=now)

    __table_args__ = (Index("ix_class_students_student_id_class_id", "student_id", "class_id"),)


class Assignment(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    __tablename__ = "assignments"

    paper_id: Mapped[UUID] = mapped_column(ForeignKey("papers.id", ondelete="RESTRICT"))
    title: Mapped[str]
    assignment_code: Mapped[str] = mapped_column(unique=True)
    status: Mapped[AssignmentStatus] = mapped_column(
        enum_col(AssignmentStatus, "assignments_status"), default=AssignmentStatus.ACTIVE
    )
    #: 新增：决策 5 的四选项之三——在线结构化作答 / 拍照上传答题卡 / 两者都要。
    answer_mode: Mapped[AnswerMode] = mapped_column(
        enum_col(AnswerMode, "assignments_answer_mode"), default=AnswerMode.BOTH
    )
    due_at: Mapped[datetime | None]
    total_score: Mapped[Any] = mapped_column(SCORE, default=0)

    __table_args__ = (
        Index("ix_assignments_tenant_id_status_updated_at", "tenant_id", "status", "updated_at"),
        Index("ix_assignments_paper_id_created_at", "paper_id", "created_at"),
    )


class AssignmentClass(TenantScoped, Base):
    __tablename__ = "assignment_classes"

    assignment_id: Mapped[UUID] = mapped_column(
        ForeignKey("assignments.id", ondelete="CASCADE"), primary_key=True
    )
    class_id: Mapped[UUID] = mapped_column(
        ForeignKey("teaching_classes.id", ondelete="RESTRICT"), primary_key=True
    )

    __table_args__ = (Index("ix_assignment_classes_class_id_assignment_id", "class_id", "assignment_id"),)


class AssignmentItem(TenantScoped, Base):
    """已布置作业的题目不能删（``question_id`` RESTRICT，docs/rebuild/04 §4.4）。

    ``snapshot`` 是布置时刻的题目快照，题库里的原题之后再修改不影响已布置的作业。
    """

    __tablename__ = "assignment_items"

    assignment_id: Mapped[UUID] = mapped_column(
        ForeignKey("assignments.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="RESTRICT"), primary_key=True
    )
    position: Mapped[int]
    max_score: Mapped[Any] = mapped_column(SCORE, default=0)
    snapshot: Mapped[dict[str, Any]]

    __table_args__ = (UniqueConstraint("assignment_id", "position"),)


class Submission(UUIDPrimaryKey, TenantScoped, Base):
    """一个学生对一份作业的提交。旧表无 created_at——提交记录在布置作业时随

    ``INSERT … VALUES (…, 'assigned', ?)`` 一次性为全班学生生成，用 updated_at
    追踪状态变化即可。
    """

    __tablename__ = "submissions"

    assignment_id: Mapped[UUID] = mapped_column(ForeignKey("assignments.id", ondelete="CASCADE"))
    class_id: Mapped[UUID] = mapped_column(ForeignKey("teaching_classes.id", ondelete="RESTRICT"))
    student_id: Mapped[UUID] = mapped_column(ForeignKey("students.id", ondelete="RESTRICT"))
    status: Mapped[SubmissionStatus] = mapped_column(
        enum_col(SubmissionStatus, "submissions_status"), default=SubmissionStatus.ASSIGNED
    )
    total_score: Mapped[Any | None] = mapped_column(SCORE)
    teacher_comment: Mapped[str] = mapped_column(default="")
    submitted_at: Mapped[datetime | None]
    graded_at: Mapped[datetime | None]
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        UniqueConstraint("assignment_id", "class_id", "student_id"),
        Index("ix_submissions_assignment_id_status_updated_at", "assignment_id", "status", "updated_at"),
        Index("ix_submissions_student_id_updated_at", "student_id", "updated_at"),
    )


class SubmissionScore(TenantScoped, Base):
    """已有成绩的题目不能删（``question_id`` RESTRICT）。新增 ``graded_by``——

    区分自动判分（客观题）、AI 批改（主观题初评）、教师复核三种来源。
    """

    __tablename__ = "submission_scores"

    submission_id: Mapped[UUID] = mapped_column(
        ForeignKey("submissions.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="RESTRICT"), primary_key=True
    )
    score: Mapped[Any] = mapped_column(SCORE, default=0)
    graded_by: Mapped[GradedBy] = mapped_column(
        enum_col(GradedBy, "submission_scores_graded_by"), default=GradedBy.TEACHER
    )
    #: AI 初评分与教师最终确认分分开存——教师复核可以覆盖 score，但 ai_score 保留
    #: 作为审计痕迹，不被覆盖删除。
    ai_score: Mapped[Any | None] = mapped_column(SCORE)
    ai_comment: Mapped[str | None]
    comment: Mapped[str] = mapped_column(default="")
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        Index("ix_submission_scores_question_id_submission_id", "question_id", "submission_id"),
    )


class SubmissionAnswer(TenantScoped, Base):
    """新表：学生每题的作答内容（决策 5：在线结构化作答 + 拍照上传）。

    结构与 submission_scores 同构——同一提交同一题一行。文本作答与图片作答二选一或并存
    （``answer_mode='both'`` 时），13 阶段据学生端实际交互细化。
    """

    __tablename__ = "submission_answers"

    submission_id: Mapped[UUID] = mapped_column(
        ForeignKey("submissions.id", ondelete="CASCADE"), primary_key=True
    )
    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="RESTRICT"), primary_key=True
    )
    answer_text: Mapped[str | None]
    #: 单选/多选题的选项字母，保序（题目里勾选的先后不重要，但展示顺序要稳定）。
    choice_keys: Mapped[list[str] | None] = mapped_column(TEXT_ARRAY)
    #: 拍照上传的答题卡图片 key，按页序保序。
    image_keys: Mapped[list[str] | None] = mapped_column(TEXT_ARRAY)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)


class GradingRun(UUIDPrimaryKey, TenantScoped, Base):
    """新表：AI 批改任务，结构对标 extraction_runs（docs/rebuild/04 §2.5）——

    同一套租约字段、同一套重试字段，13 阶段的批改 worker 复用 08 阶段的队列实现。
    幂等键约定为 ``{submission_id}:grade-v1``（R4 移交表，见文末笔记），应用层拼接写入。
    """

    __tablename__ = "grading_runs"

    submission_id: Mapped[UUID] = mapped_column(ForeignKey("submissions.id", ondelete="CASCADE"))
    status: Mapped[ExtractionRunStatus] = mapped_column(enum_col(ExtractionRunStatus, "grading_runs_status"))
    attempt: Mapped[int] = mapped_column(default=1)
    idempotency_key: Mapped[str | None] = mapped_column(unique=True)
    model_profile_id: Mapped[UUID | None]
    result_json: Mapped[dict[str, Any] | None]
    error: Mapped[str | None]
    error_code: Mapped[str | None]
    next_attempt_at: Mapped[datetime | None]
    lease_owner: Mapped[str | None]
    lease_expires_at: Mapped[datetime | None]
    created_at: Mapped[datetime] = mapped_column(default=now)
    finished_at: Mapped[datetime | None]

    __table_args__ = (
        Index("ix_grading_runs_submission_id_created_at", "submission_id", "created_at"),
        Index("ix_grading_runs_status_next_attempt_at", "status", "next_attempt_at"),
    )


class MistakeBook(TenantScoped, Base):
    """新表：错题本。学生做错的题目自动或手动收录，供自主练习域引用。"""

    __tablename__ = "mistake_book"

    student_id: Mapped[UUID] = mapped_column(ForeignKey("students.id", ondelete="RESTRICT"), primary_key=True)
    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="RESTRICT"), primary_key=True
    )
    #: 最近一次答错的来源提交，供教师追溯——提交被删（罕见）时置空，错题本条目本身保留。
    source_submission_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("submissions.id", ondelete="SET NULL")
    )
    resolved: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)


class PracticeSession(UUIDPrimaryKey, TenantScoped, Base):
    """新表：自主练习会话（决策 5 的四选项之四）。一次会话是学生自己发起的一组题目。"""

    __tablename__ = "practice_sessions"

    student_id: Mapped[UUID] = mapped_column(ForeignKey("students.id", ondelete="RESTRICT"))
    filters: Mapped[dict[str, Any] | None]
    question_ids: Mapped[list[Any]] = mapped_column(default=list)
    score: Mapped[Any | None] = mapped_column(SCORE)
    created_at: Mapped[datetime] = mapped_column(default=now)
    completed_at: Mapped[datetime | None]

    __table_args__ = (Index("ix_practice_sessions_student_id_created_at", "student_id", "created_at"),)
