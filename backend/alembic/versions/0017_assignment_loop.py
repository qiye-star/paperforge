"""13: 学生端·作业闭环——提交 7 态、评分行扩展、批改运行租约、错题本 / 练习对齐规格

Revision ID: 0017
Revises: 0016
Create Date: 2026-09-28

docs/plan/13 §4.2（学生端·作业闭环）。04 阶段建表时这组表的列是「最小可用集合」（``db/models/teaching.py``
模块 docstring：13 阶段据实际需要扩展列），而且**没有任何端点写过它们**——但迁移是历史快照，不假设空表：
能从旧列推出来的新列都先补齐再加 NOT NULL；推不出来的（``grading_runs.idempotency_key`` 为空的行、
``mistake_book.source_submission_id`` 为空的行）让 ``SET NOT NULL`` 当场失败、整条迁移回滚，不静默造数据。
临时 ``server_default`` 一律随即去掉——全库不留 ``server_default``（``tests/unit/test_timestamp_columns.py``）。

1. ``submissions``：状态机从 ``assigned|submitted|graded`` 换成规格的 7 态（R1）。先把旧值 ``graded`` 改成
   ``published``（与 15 阶段导入旧数据的对照一致），并重建 CHECK ``ck_submissions_submissions_status``——
   CHECK 不能原地改，只能先 drop、改值、再 create（先改值会被旧 CHECK 拒绝）。加 ``started_at``（第一次打开作答）、``published_at``（教师发布），
   均可空；``graded_at`` 保留，语义是「最后一次变成 ``reviewed`` 的时刻」。加唯一约束
   ``uq_submissions_assignment_id_student_id``（R16：一名学生一份提交，学生同时在多个被选班里时只在第一个班
   下建一条）；旧的 ``(assignment, class, student)`` 唯一约束被它蕴含，保留不动。
2. ``assignments``：``partial_credit_multiple``（D5，多选少选且没错选得一半分，每份作业一个开关，默认关；临时
   ``server_default false`` 补齐存量行）；``created_by`` → ``users.id`` ON DELETE SET NULL（布置的教师，账号被删
   只置空，与 ``CreatedByMixin`` 在别处的语义一致）。
3. ``submission_scores``：``score`` 改可空（R2：NULL = 还没分——自动给分未出结果、被教师驳回、无标准答案等
   教师打分）；它本来就没有库级默认值，ORM 的 ``default=0`` 同步去掉。加 ``ai_key_points``（JSONB，得分要点）、
   ``ai_confidence``（NUMERIC(4,3)，CHECK ``ck_submission_scores_ai_confidence_range`` 限定 0~1）、
   ``confirmed_at``（教师确认时刻，R3 的 ``reviewed`` 判定依据）。存量行是 04 语义下的「已给出的分」，
   非 ``ai`` 来源的按 ``updated_at`` 视为已确认。
4. ``submission_answers``：``answered_at``（规格 §1.1，NOT NULL；临时默认 ``now()`` 加列后改成存量行自己的
   ``updated_at``）。不加 ``kind``——文字、选项、图片可以并存，由三列是否为空派生，单值 ``kind`` 表达不了。
5. ``grading_runs``（R7）：``attempt`` 改成从 0 起、claim 时 +1（同 08 的 ``document_jobs``）——这一列本来就没有
   库级默认值，改的是 ORM 的 ``default``，库里不需要动作。加 ``provider``/``model``（本次实际用的模型，
   可空：排队时还不知道）、``queued_at``/``updated_at``（NOT NULL，临时默认 ``now()`` 后按 ``created_at`` /
   ``finished_at`` 补齐）。先把「running 却没有租约」的存量行拉回 ``queued``（同 0005 的修约顺序：ADD
   CONSTRAINT 会立刻对全表求值），再加 CHECK ``ck_grading_runs_running_has_lease`` 与活跃租约的部分索引
   ``ix_grading_runs_lease_expires_at_running``（``WHERE status = 'running'``，给回收器用）。
   ``idempotency_key`` 改 NOT NULL：一份提交一条运行，幂等键 ``{submission_id}:grade-v1`` 由应用层写入，
   教师「重新自动给分」复用同一行而不是换键。
6. ``tenant_settings``：批改队列的租户级并发与熔断（R6/R20），与识题的五列各自独立——批改连续失败只暂停批改。
   ``grading_concurrency``（默认 4，CHECK ``ck_tenant_settings_grading_concurrency_range`` 1~100，与识题同一范围）、
   ``grading_paused``、``grading_pause_reason``、``grading_paused_at``、``grading_failure_streak``。
7. ``mistake_book``（R15）对齐规格 §1.4：加 ``source``（``assignment|practice``，CHECK
   ``ck_mistake_book_mistake_book_source``）、``source_id``、``first_wrong_at``、``last_wrong_at``、``wrong_count``、
   ``correct_streak``（连续做对次数，到 2 即掌握）、``mastered_at``；存量行按旧列推出（来源都是作业、
   ``source_id`` 取旧 ``source_submission_id``、``resolved`` 的行视为已掌握）。删 ``resolved``（被
   ``mastered_at`` 取代）与 ``source_submission_id``（练习来源没有提交，``source_id`` 因此不是外键）。
   加索引 ``ix_mistake_book_student_id_mastered_at_last_wrong_at``（错题本列表：按学生、未掌握、最近答错排序）。
8. ``practice_sessions``：对齐规格 §1.4 的列名——``created_at → started_at``、``completed_at → finished_at``、
   ``filters → filters_json``（改名保数据，不是删了重建）；索引随列改名为 ``ix_practice_sessions_student_id_started_at``
   （PostgreSQL 的索引跟着列走，只需要改索引名）。加 ``mode``（``by_tag|by_mistake|random``，CHECK
   ``ck_practice_sessions_practice_sessions_mode``；存量行临时补 ``random``）、``answers``/``results``（JSONB，
   交卷时的作答与判定快照）。
9. ``students``：部分唯一索引 ``uq_students_tenant_id_user_id``（``WHERE user_id IS NOT NULL``，R17）——「当前学生」
   按 ``(tenant_id, user_id)`` 解析，一个账号在一个租户里只能关联一条学生档案；没关联账号的花名册行不受限。

每个 ``op.execute()`` 恰好一条语句（asyncpg 的 prepared statement 不接受多语句字符串，见 0002），没有 f-string
拼 SQL（ruff S608）。downgrade 完整反向；状态与分数的回退是有损的（7 态折回 3 态、NULL 分回填 0），这是回到
旧约束的唯一办法，与 0005 的修约一样不追求可逆。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "0017"
down_revision: str | Sequence[str] | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_JSONB = sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql")


def upgrade() -> None:
    # ── 1. submissions ──────────────────────────────────────────────────────
    # 先摘旧 CHECK 再改值：'published' 不在旧取值集合里，顺序反过来 UPDATE 会被旧约束拒绝。
    op.drop_constraint(op.f("ck_submissions_submissions_status"), "submissions", type_="check")
    op.execute("UPDATE submissions SET status = 'published' WHERE status = 'graded'")
    op.create_check_constraint(
        op.f("ck_submissions_submissions_status"),
        "submissions",
        "status IN ('assigned', 'in_progress', 'submitted', 'ai_grading', 'ai_graded', 'reviewed', 'published')",
    )
    op.add_column("submissions", sa.Column("started_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("submissions", sa.Column("published_at", sa.DateTime(timezone=True), nullable=True))
    op.create_unique_constraint(
        op.f("uq_submissions_assignment_id_student_id"), "submissions", ["assignment_id", "student_id"]
    )

    # ── 2. assignments ──────────────────────────────────────────────────────
    op.add_column(
        "assignments",
        sa.Column("partial_credit_multiple", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.alter_column("assignments", "partial_credit_multiple", server_default=None)
    op.add_column("assignments", sa.Column("created_by", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_assignments_created_by_users"),
        "assignments",
        "users",
        ["created_by"],
        ["id"],
        ondelete="SET NULL",
    )

    # ── 3. submission_scores ────────────────────────────────────────────────
    op.alter_column(
        "submission_scores", "score", existing_type=sa.Numeric(precision=6, scale=2), nullable=True
    )
    op.add_column("submission_scores", sa.Column("ai_key_points", _JSONB, nullable=True))
    op.add_column(
        "submission_scores", sa.Column("ai_confidence", sa.Numeric(precision=4, scale=3), nullable=True)
    )
    op.add_column("submission_scores", sa.Column("confirmed_at", sa.DateTime(timezone=True), nullable=True))
    op.execute("UPDATE submission_scores SET confirmed_at = updated_at WHERE graded_by <> 'ai'")
    op.create_check_constraint(
        op.f("ck_submission_scores_ai_confidence_range"),
        "submission_scores",
        "ai_confidence BETWEEN 0 AND 1",
    )

    # ── 4. submission_answers ───────────────────────────────────────────────
    op.add_column(
        "submission_answers",
        sa.Column("answered_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
    )
    op.execute("UPDATE submission_answers SET answered_at = updated_at")
    op.alter_column("submission_answers", "answered_at", server_default=None)

    # ── 5. grading_runs ─────────────────────────────────────────────────────
    op.add_column("grading_runs", sa.Column("provider", sa.Text(), nullable=True))
    op.add_column("grading_runs", sa.Column("model", sa.Text(), nullable=True))
    op.add_column(
        "grading_runs",
        sa.Column("queued_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
    )
    op.add_column(
        "grading_runs",
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
    )
    op.execute("UPDATE grading_runs SET queued_at = created_at, updated_at = COALESCE(finished_at, created_at)")
    op.alter_column("grading_runs", "queued_at", server_default=None)
    op.alter_column("grading_runs", "updated_at", server_default=None)
    op.alter_column("grading_runs", "idempotency_key", existing_type=sa.Text(), nullable=False)
    op.execute(
        "UPDATE grading_runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL "
        "WHERE status = 'running' AND (lease_owner IS NULL OR lease_expires_at IS NULL)"
    )
    op.create_check_constraint(
        op.f("ck_grading_runs_running_has_lease"),
        "grading_runs",
        "status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)",
    )
    op.create_index(
        "ix_grading_runs_lease_expires_at_running",
        "grading_runs",
        ["lease_expires_at"],
        postgresql_where=sa.text("status = 'running'"),
    )

    # ── 6. tenant_settings ──────────────────────────────────────────────────
    op.add_column(
        "tenant_settings",
        sa.Column("grading_concurrency", sa.Integer(), nullable=False, server_default=sa.text("4")),
    )
    op.add_column(
        "tenant_settings",
        sa.Column("grading_paused", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.add_column("tenant_settings", sa.Column("grading_pause_reason", sa.Text(), nullable=True))
    op.add_column(
        "tenant_settings", sa.Column("grading_paused_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column(
        "tenant_settings",
        sa.Column("grading_failure_streak", sa.Integer(), nullable=False, server_default=sa.text("0")),
    )
    op.alter_column("tenant_settings", "grading_concurrency", server_default=None)
    op.alter_column("tenant_settings", "grading_paused", server_default=None)
    op.alter_column("tenant_settings", "grading_failure_streak", server_default=None)
    op.create_check_constraint(
        op.f("ck_tenant_settings_grading_concurrency_range"),
        "tenant_settings",
        "grading_concurrency BETWEEN 1 AND 100",
    )

    # ── 7. mistake_book ─────────────────────────────────────────────────────
    op.add_column(
        "mistake_book",
        sa.Column(
            "source",
            sa.Enum(
                "assignment",
                "practice",
                name="mistake_book_source",
                native_enum=False,
                create_constraint=True,
                length=32,
            ),
            nullable=True,
        ),
    )
    op.add_column("mistake_book", sa.Column("source_id", sa.Uuid(), nullable=True))
    op.add_column("mistake_book", sa.Column("first_wrong_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("mistake_book", sa.Column("last_wrong_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "mistake_book",
        sa.Column("wrong_count", sa.Integer(), nullable=False, server_default=sa.text("1")),
    )
    op.add_column(
        "mistake_book",
        sa.Column("correct_streak", sa.Integer(), nullable=False, server_default=sa.text("0")),
    )
    op.add_column("mistake_book", sa.Column("mastered_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(
        "UPDATE mistake_book SET source = 'assignment', source_id = source_submission_id, "
        "first_wrong_at = created_at, last_wrong_at = updated_at, "
        "mastered_at = CASE WHEN resolved THEN updated_at END"
    )
    op.alter_column("mistake_book", "source", nullable=False)
    op.alter_column("mistake_book", "source_id", nullable=False)
    op.alter_column("mistake_book", "first_wrong_at", nullable=False)
    op.alter_column("mistake_book", "last_wrong_at", nullable=False)
    op.alter_column("mistake_book", "wrong_count", server_default=None)
    op.alter_column("mistake_book", "correct_streak", server_default=None)
    op.drop_constraint(
        op.f("fk_mistake_book_source_submission_id_submissions"), "mistake_book", type_="foreignkey"
    )
    op.drop_column("mistake_book", "source_submission_id")
    op.drop_column("mistake_book", "resolved")
    op.create_index(
        "ix_mistake_book_student_id_mastered_at_last_wrong_at",
        "mistake_book",
        ["student_id", "mastered_at", "last_wrong_at"],
    )

    # ── 8. practice_sessions ────────────────────────────────────────────────
    op.alter_column("practice_sessions", "created_at", new_column_name="started_at")
    op.alter_column("practice_sessions", "completed_at", new_column_name="finished_at")
    op.alter_column("practice_sessions", "filters", new_column_name="filters_json")
    op.execute(
        "ALTER INDEX ix_practice_sessions_student_id_created_at "
        "RENAME TO ix_practice_sessions_student_id_started_at"
    )
    op.add_column(
        "practice_sessions",
        sa.Column(
            "mode",
            sa.Enum(
                "by_tag",
                "by_mistake",
                "random",
                name="practice_sessions_mode",
                native_enum=False,
                create_constraint=True,
                length=32,
            ),
            nullable=False,
            server_default="random",
        ),
    )
    op.alter_column("practice_sessions", "mode", server_default=None)
    op.add_column("practice_sessions", sa.Column("answers", _JSONB, nullable=True))
    op.add_column("practice_sessions", sa.Column("results", _JSONB, nullable=True))

    # ── 9. students ─────────────────────────────────────────────────────────
    op.create_index(
        "uq_students_tenant_id_user_id",
        "students",
        ["tenant_id", "user_id"],
        unique=True,
        postgresql_where=sa.text("user_id IS NOT NULL"),
    )


def downgrade() -> None:
    # ── 9. students ─────────────────────────────────────────────────────────
    op.drop_index(
        "uq_students_tenant_id_user_id",
        table_name="students",
        postgresql_where=sa.text("user_id IS NOT NULL"),
    )

    # ── 8. practice_sessions ────────────────────────────────────────────────
    op.drop_column("practice_sessions", "results")
    op.drop_column("practice_sessions", "answers")
    op.drop_constraint(
        op.f("ck_practice_sessions_practice_sessions_mode"), "practice_sessions", type_="check"
    )
    op.drop_column("practice_sessions", "mode")
    op.execute(
        "ALTER INDEX ix_practice_sessions_student_id_started_at "
        "RENAME TO ix_practice_sessions_student_id_created_at"
    )
    op.alter_column("practice_sessions", "filters_json", new_column_name="filters")
    op.alter_column("practice_sessions", "finished_at", new_column_name="completed_at")
    op.alter_column("practice_sessions", "started_at", new_column_name="created_at")

    # ── 7. mistake_book ─────────────────────────────────────────────────────
    op.drop_index("ix_mistake_book_student_id_mastered_at_last_wrong_at", table_name="mistake_book")
    op.add_column(
        "mistake_book",
        sa.Column("resolved", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.alter_column("mistake_book", "resolved", server_default=None)
    op.add_column("mistake_book", sa.Column("source_submission_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_mistake_book_source_submission_id_submissions"),
        "mistake_book",
        "submissions",
        ["source_submission_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.execute("UPDATE mistake_book SET resolved = (mastered_at IS NOT NULL)")
    op.execute(
        "UPDATE mistake_book SET source_submission_id = source_id "
        "WHERE source = 'assignment' AND source_id IN (SELECT id FROM submissions)"
    )
    op.drop_column("mistake_book", "mastered_at")
    op.drop_column("mistake_book", "correct_streak")
    op.drop_column("mistake_book", "wrong_count")
    op.drop_column("mistake_book", "last_wrong_at")
    op.drop_column("mistake_book", "first_wrong_at")
    op.drop_column("mistake_book", "source_id")
    op.drop_constraint(op.f("ck_mistake_book_mistake_book_source"), "mistake_book", type_="check")
    op.drop_column("mistake_book", "source")

    # ── 6. tenant_settings ──────────────────────────────────────────────────
    op.drop_constraint(
        op.f("ck_tenant_settings_grading_concurrency_range"), "tenant_settings", type_="check"
    )
    op.drop_column("tenant_settings", "grading_failure_streak")
    op.drop_column("tenant_settings", "grading_paused_at")
    op.drop_column("tenant_settings", "grading_pause_reason")
    op.drop_column("tenant_settings", "grading_paused")
    op.drop_column("tenant_settings", "grading_concurrency")

    # ── 5. grading_runs ─────────────────────────────────────────────────────
    op.drop_index(
        "ix_grading_runs_lease_expires_at_running",
        table_name="grading_runs",
        postgresql_where=sa.text("status = 'running'"),
    )
    op.drop_constraint(op.f("ck_grading_runs_running_has_lease"), "grading_runs", type_="check")
    op.alter_column("grading_runs", "idempotency_key", existing_type=sa.Text(), nullable=True)
    op.drop_column("grading_runs", "updated_at")
    op.drop_column("grading_runs", "queued_at")
    op.drop_column("grading_runs", "model")
    op.drop_column("grading_runs", "provider")

    # ── 4. submission_answers ───────────────────────────────────────────────
    op.drop_column("submission_answers", "answered_at")

    # ── 3. submission_scores ────────────────────────────────────────────────
    op.drop_constraint(
        op.f("ck_submission_scores_ai_confidence_range"), "submission_scores", type_="check"
    )
    op.drop_column("submission_scores", "confirmed_at")
    op.drop_column("submission_scores", "ai_confidence")
    op.drop_column("submission_scores", "ai_key_points")
    op.execute("UPDATE submission_scores SET score = 0 WHERE score IS NULL")
    op.alter_column(
        "submission_scores", "score", existing_type=sa.Numeric(precision=6, scale=2), nullable=False
    )

    # ── 2. assignments ──────────────────────────────────────────────────────
    op.drop_constraint(op.f("fk_assignments_created_by_users"), "assignments", type_="foreignkey")
    op.drop_column("assignments", "created_by")
    op.drop_column("assignments", "partial_credit_multiple")

    # ── 1. submissions ──────────────────────────────────────────────────────
    op.drop_constraint(op.f("uq_submissions_assignment_id_student_id"), "submissions", type_="unique")
    op.drop_column("submissions", "published_at")
    op.drop_column("submissions", "started_at")
    op.drop_constraint(op.f("ck_submissions_submissions_status"), "submissions", type_="check")
    op.execute("UPDATE submissions SET status = 'assigned' WHERE status = 'in_progress'")
    op.execute(
        "UPDATE submissions SET status = 'submitted' WHERE status IN ('ai_grading', 'ai_graded', 'reviewed')"
    )
    op.execute("UPDATE submissions SET status = 'graded' WHERE status = 'published'")
    op.create_check_constraint(
        op.f("ck_submissions_submissions_status"),
        "submissions",
        "status IN ('assigned', 'submitted', 'graded')",
    )
