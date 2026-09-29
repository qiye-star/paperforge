"""teaching：班级、学生、作业、提交与批改。移植自 db/schema.ts 的 teaching_classes /
students / class_students / assignments / assignment_classes / assignment_items /
submissions / submission_scores（docs/rebuild/04 §2.5）。

class_teachers / submission_answers / grading_runs / mistake_book / practice_sessions
是新表，字段清单是 13/14 阶段设计前的最小可用集合（docs/rebuild/04 §2.5 原文：
「新增学生作答域」），04 阶段只建列，不产生这些新状态机的行。

13 阶段（docs/plan/13 §4.2，迁移 0017）按作业闭环的实际需要扩展：提交 7 态（R1）、一名学生一份提交
（R16）、评分行的可空分与自动给分字段（R2）、批改运行的租约不变量（R7）、错题本 / 练习对齐规格
§1.4（R15）、一个账号只关联一个学生档案（R17）。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

import sqlalchemy as sa
from sqlalchemy import CheckConstraint, ForeignKey, Index, String, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import (
    AnswerMode,
    AssignmentStatus,
    ClassTeacherRole,
    CommentTemplateKind,
    ExtractionRunStatus,
    GradedBy,
    MistakeSource,
    PracticeMode,
    RetryQuestionMode,
    RetryReveal,
    SubmissionStatus,
)
from jianti_adapters.db.mixins import TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import JSONB_, SCORE, TEXT_ARRAY, enum_col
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
        # 迁移 0017（docs/plan/13 R17）：一个账号在一个租户里只关联一条学生档案——「当前学生」
        # 按 ``(tenant_id, user_id)`` 解析，必须唯一；没关联账号的花名册行（NULL）不受限。
        Index(
            "uq_students_tenant_id_user_id",
            "tenant_id",
            "user_id",
            unique=True,
            postgresql_where=text("user_id IS NOT NULL"),
        ),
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
    #: 迁移 0017（D5）：多选题部分分开关——少选且没有选错得一半分。每份作业一个，默认关。
    partial_credit_multiple: Mapped[bool] = mapped_column(default=False)
    #: 迁移 0017：布置这份作业的教师。账号被删只置空，作业本身保留（同 ``CreatedByMixin`` 的语义）。
    created_by: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    #: 迁移 0019：学生能否凭作业码自己领这份作业（只拿这一份，不进班级）。新布置的默认开，教师随时可关；
    #: 迁移前已有的作业默认关。
    join_code_enabled: Mapped[bool] = mapped_column(default=False)
    #: 迁移 0020（13c）：交卷且答案公布后可以重练。新布置的默认开，迁移前的作业默认关。
    retry_enabled: Mapped[bool] = mapped_column(default=False)
    retry_reveal: Mapped[RetryReveal] = mapped_column(
        enum_col(RetryReveal, "assignments_retry_reveal"), default=RetryReveal.AFTER_PUBLISHED
    )
    retry_question_mode: Mapped[RetryQuestionMode] = mapped_column(
        enum_col(RetryQuestionMode, "assignments_retry_question_mode"), default=RetryQuestionMode.ORIGINAL
    )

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

    迁移 0017：``started_at``（第一次打开作答）、``published_at``（教师发布）；``graded_at`` 保留，
    语义是「最后一次变成 ``reviewed`` 的时刻」。一名学生一份提交（R16）——学生同时在多个被选班里时
    只在第一个班下建一条；旧的 ``(assignment, class, student)`` 唯一约束保留（被新约束蕴含，无害）。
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
    started_at: Mapped[datetime | None]
    submitted_at: Mapped[datetime | None]
    graded_at: Mapped[datetime | None]
    published_at: Mapped[datetime | None]
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        UniqueConstraint("assignment_id", "class_id", "student_id"),
        UniqueConstraint("assignment_id", "student_id"),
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
    #: 迁移 0017（R2）：可空，NULL = 还没分（自动给分未出结果 / 被驳回 / 无标准答案等教师）。
    score: Mapped[Any | None] = mapped_column(SCORE)
    graded_by: Mapped[GradedBy] = mapped_column(
        enum_col(GradedBy, "submission_scores_graded_by"), default=GradedBy.TEACHER
    )
    #: AI 初评分与教师最终确认分分开存——教师复核可以覆盖 score，但 ai_score 保留
    #: 作为审计痕迹，不被覆盖删除。
    ai_score: Mapped[Any | None] = mapped_column(SCORE)
    ai_comment: Mapped[str | None]
    #: 迁移 0017（R2/R9）：自动给分的得分要点 ``[{point, earned}]`` 与置信度 ``[0, 1]``——同 ``ai_*``，
    #: 教师操作永不覆盖。
    ai_key_points: Mapped[list[Any] | None] = mapped_column(JSONB_)
    ai_confidence: Mapped[Any | None] = mapped_column(sa.Numeric(4, 3))
    #: 迁移 0017（R2/R3）：教师确认的时刻。客观题判分与教师改分写入即确认；自动给分要教师采纳才确认——
    #: 一份提交每题 ``score IS NOT NULL AND confirmed_at IS NOT NULL`` 才能进 ``reviewed``。
    confirmed_at: Mapped[datetime | None]
    comment: Mapped[str] = mapped_column(default="")
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        Index("ix_submission_scores_question_id_submission_id", "question_id", "submission_id"),
        CheckConstraint("ai_confidence BETWEEN 0 AND 1", name="ai_confidence_range"),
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
    #: 迁移 0017：学生最后一次改这道题作答的时刻（规格 §1.1 的 ``answered_at``）。不加 ``kind``——
    #: 文字 / 选项 / 图片可以并存，由三列是否为空派生，单值 ``kind`` 表达不了。
    answered_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)


class GradingRun(UUIDPrimaryKey, TenantScoped, Base):
    """新表：AI 批改任务，结构对标 extraction_runs（docs/rebuild/04 §2.5）——

    同一套租约字段、同一套重试字段。幂等键约定为 ``{submission_id}:grade-v1``（R4 移交表，见文末笔记），
    应用层拼接写入。

    迁移 0017（docs/plan/13 R7）：一份提交一条运行，教师「重新自动给分」复用同一行（``failed → queued``、
    ``attempt = 0``），所以幂等键 NOT NULL；``attempt`` 从 0 起、claim 时 +1（同 08）；
    加 ``provider``/``model``（本次实际用的模型）、``queued_at``/``updated_at``、``running`` 必有租约的 CHECK
    与活跃租约的部分索引。
    批改 SQL 是另起的一套（``jianti_adapters/queue/grading_*.py``，R5），不复用 08 的模块。
    """

    __tablename__ = "grading_runs"

    submission_id: Mapped[UUID] = mapped_column(ForeignKey("submissions.id", ondelete="CASCADE"))
    status: Mapped[ExtractionRunStatus] = mapped_column(enum_col(ExtractionRunStatus, "grading_runs_status"))
    attempt: Mapped[int] = mapped_column(default=0)
    idempotency_key: Mapped[str] = mapped_column(unique=True)
    model_profile_id: Mapped[UUID | None]
    provider: Mapped[str | None]
    model: Mapped[str | None]
    result_json: Mapped[dict[str, Any] | None]
    error: Mapped[str | None]
    error_code: Mapped[str | None]
    next_attempt_at: Mapped[datetime | None]
    lease_owner: Mapped[str | None]
    lease_expires_at: Mapped[datetime | None]
    queued_at: Mapped[datetime] = mapped_column(default=now)
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)
    finished_at: Mapped[datetime | None]

    __table_args__ = (
        Index("ix_grading_runs_submission_id_created_at", "submission_id", "created_at"),
        Index("ix_grading_runs_status_next_attempt_at", "status", "next_attempt_at"),
        CheckConstraint(
            "status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)",
            name="running_has_lease",
        ),
        # 租约回收 SQL 的索引支撑：running 行只占全表极小一部分。
        Index(
            "ix_grading_runs_lease_expires_at_running",
            "lease_expires_at",
            postgresql_where=text("status = 'running'"),
        ),
    )


class MistakeBook(TenantScoped, Base):
    """新表：错题本。学生做错的题目自动收录，供自主练习域引用。

    迁移 0017（docs/plan/13 R15）对齐规格 §1.4：``source``/``source_id``（最近一次答错来自哪次作业或练习）、
    首次 / 最近答错时刻、答错次数、连续做对次数（到 ``MASTERY_STREAK`` 即 ``mastered_at``）。删掉 04 的
    ``resolved``（被 ``mastered_at`` 取代）与 ``source_submission_id``（被 ``source``/``source_id`` 取代——
    练习来源没有提交）；``source_id`` 因此不是外键，指向哪张表由 ``source`` 决定。
    """

    __tablename__ = "mistake_book"

    student_id: Mapped[UUID] = mapped_column(ForeignKey("students.id", ondelete="RESTRICT"), primary_key=True)
    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="RESTRICT"), primary_key=True
    )
    source: Mapped[MistakeSource] = mapped_column(enum_col(MistakeSource, "mistake_book_source"))
    source_id: Mapped[UUID]
    first_wrong_at: Mapped[datetime]
    last_wrong_at: Mapped[datetime]
    wrong_count: Mapped[int] = mapped_column(default=1)
    correct_streak: Mapped[int] = mapped_column(default=0)
    mastered_at: Mapped[datetime | None]
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    __table_args__ = (
        Index(
            "ix_mistake_book_student_id_mastered_at_last_wrong_at",
            "student_id",
            "mastered_at",
            "last_wrong_at",
        ),
    )


class PracticeSession(UUIDPrimaryKey, TenantScoped, Base):
    """新表：自主练习会话（决策 5 的四选项之四）。一次会话是学生自己发起的一组题目。

    迁移 0017（docs/plan/13 §4.2）对齐规格 §1.4：``created_at → started_at``、``completed_at → finished_at``、
    ``filters → filters_json``（改名），加 ``mode`` 与作答 / 结果快照 ``answers``/``results``。
    练习不计入成绩。
    """

    __tablename__ = "practice_sessions"

    student_id: Mapped[UUID] = mapped_column(ForeignKey("students.id", ondelete="RESTRICT"))
    mode: Mapped[PracticeMode] = mapped_column(enum_col(PracticeMode, "practice_sessions_mode"))
    filters_json: Mapped[dict[str, Any] | None]
    #: 迁移 0020（13c）：重练会话所属的作业；自主练习为空。
    assignment_id: Mapped[UUID | None] = mapped_column(ForeignKey("assignments.id", ondelete="SET NULL"))
    question_ids: Mapped[list[Any]] = mapped_column(default=list)
    answers: Mapped[list[Any] | None] = mapped_column(JSONB_)
    results: Mapped[list[Any] | None] = mapped_column(JSONB_)
    score: Mapped[Any | None] = mapped_column(SCORE)
    started_at: Mapped[datetime] = mapped_column(default=now)
    finished_at: Mapped[datetime | None]

    __table_args__ = (
        Index("ix_practice_sessions_student_id_started_at", "student_id", "started_at"),
        Index(
            "ix_practice_sessions_student_id_assignment_id_started_at",
            "student_id",
            "assignment_id",
            "started_at",
        ),
    )


class CommentTemplate(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """新表（13 追加需求「评语模板」，迁移 0018）：教师自建的常用评语，按类别（逐题 / 总评）分组。

    只属于建它的教师本人——同校其他教师看不到；教师账号被删，模板随之删除（CASCADE）。
    ``text`` 存规范化之后的文字（``jianti_domains.teaching.comment_templates.normalize_template_text``），
    唯一约束 ``(owner_id, kind, text)`` 兜住重名；``position`` 是本人同类模板里的排序位，新建取末尾。
    内置预设不落库。
    """

    __tablename__ = "comment_templates"

    owner_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    kind: Mapped[CommentTemplateKind] = mapped_column(enum_col(CommentTemplateKind, "comment_templates_kind"))
    text: Mapped[str] = mapped_column(String(200))
    position: Mapped[int]

    __table_args__ = (
        UniqueConstraint("owner_id", "kind", "text"),
        Index(
            "ix_comment_templates_tenant_id_owner_id_kind_position",
            "tenant_id",
            "owner_id",
            "kind",
            "position",
        ),
    )
