"""extraction runtime constraints and dispatch indexes

Revision ID: 0005
Revises: 0004
Create Date: 2026-09-24

docs/rebuild/08 阶段 T9：识题管道的租约/重试不变量此前只在应用层靠双重 IS NOT NULL
防御（见 ingestion.py DocumentJob 的类 docstring："lib/job-lease.ts 的租约字段原样
保留...旧实现靠 IS NOT NULL AND lease_expires_at >= ? 两次防御；这里用 CHECK 结构性
排除掉那个需要防御的状态"），从未真正落到数据库约束上；tenant_settings.
extraction_concurrency 的 1..100 范围也只写在文档里，没有任何东西真正拦住越界值。
四条 CHECK 把这些不变量钉死；四条部分索引给 09 起的派发/租约回收 SQL 提供索引支撑
——排队中/处理中/待重试的行各自只占全表极小一部分，部分索引比对应的全表索引小得多。

**修约顺序很重要**：Step 1 的四条 UPDATE 必须先于 Step 2 的四条 ALTER TABLE ADD
CONSTRAINT 执行。PostgreSQL 的 ADD CONSTRAINT 会立刻针对表中全部既存行求值，不是
只对之后的写入生效——如果表里已经存在违反新约束的行（例如某个进程崩溃后遗留的
status='processing' 但 lease_owner/lease_expires_at 为 NULL 的行），ADD CONSTRAINT
本身就会失败，整条迁移回滚，008 阶段的租约 SQL 永远建不起来。先用等价于旧
db/bootstrap.ts 崩溃修复逻辑的 UPDATE 把这些行拉回一致状态，约束才能顺利建立。

downgrade() 只回滚约束与索引本身，不撤销 Step 1 的修约 UPDATE——那些 UPDATE 把
"崩溃后残留的不一致行"改成了"合法的排队中状态"，这个动作没有可逆的对应操作（就像
0002 的 downgrade 也无法恢复触发器曾经拒绝掉的写入一样）；downgrade 之后这批行仍然
是合法的 queued 行，这是预期行为，不是数据丢失。

四条 CHECK 写成 ``status <> 'x' OR (...)`` 而不是 ``NOT (...)``：status 在这四张表上
都是 NOT NULL，没有三值逻辑意外，这样写意图也更直接可读。

每个 ``op.execute()`` 恰好一条语句（asyncpg 的 prepared statement 协议不接受一次插入
多条顶层语句，见 0002 的 docstring），且没有 SQL 是用 f-string 拼出来的（ruff S608
规则会挡这个写法，即便这里全是静态字面量，不涉及任何用户输入）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0005"
down_revision: str | Sequence[str] | None = "0004"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # -- Step 1: 修约既存违规行（必须先于 Step 2 的 ADD CONSTRAINT，见模块 docstring）--
    op.execute(
        "UPDATE document_jobs "
        "SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, "
        "next_attempt_at = NULL, stream_phase = 'queued' "
        "WHERE status = 'processing' AND (lease_owner IS NULL OR lease_expires_at IS NULL)"
    )
    op.execute(
        "UPDATE extraction_runs "
        "SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL "
        "WHERE status = 'running' AND (lease_owner IS NULL OR lease_expires_at IS NULL)"
    )
    op.execute(
        "UPDATE document_jobs SET next_attempt_at = queued_at "
        "WHERE status = 'retry_wait' AND next_attempt_at IS NULL"
    )
    op.execute(
        "UPDATE tenant_settings "
        "SET extraction_concurrency = LEAST(GREATEST(extraction_concurrency, 1), 100) "
        "WHERE extraction_concurrency NOT BETWEEN 1 AND 100"
    )

    # -- Step 2: 四条 CHECK（名字必须和 db/models/{ingestion,billing}.py 里镜像的 -----
    # CheckConstraint(name=...) 经命名约定渲染出来的名字逐字相同，否则
    # test_autogenerate_produces_no_diff 会报"约束名不同"这一类漂移）。
    op.execute(
        "ALTER TABLE document_jobs ADD CONSTRAINT ck_document_jobs_processing_has_lease "
        "CHECK (status <> 'processing' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))"
    )
    op.execute(
        "ALTER TABLE extraction_runs ADD CONSTRAINT ck_extraction_runs_running_has_lease "
        "CHECK (status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL))"
    )
    op.execute(
        "ALTER TABLE document_jobs ADD CONSTRAINT ck_document_jobs_retry_wait_has_next_attempt "
        "CHECK (status <> 'retry_wait' OR next_attempt_at IS NOT NULL)"
    )
    op.execute(
        "ALTER TABLE tenant_settings ADD CONSTRAINT ck_tenant_settings_extraction_concurrency_range "
        "CHECK (extraction_concurrency BETWEEN 1 AND 100)"
    )

    # -- Step 3: 四条非唯一部分索引 --------------------------------------------
    # 非唯一——SQLite（tests/api 的假 DB）下会退化成普通非唯一索引，无害，不需要进
    # tests/api/conftest.py 的 _SQLITE_INCOMPATIBLE_INDEXES（那份名单只治部分**唯一**
    # 索引退化成无条件唯一索引这一种坑）。
    op.create_index(
        "ix_document_jobs_dispatch",
        "document_jobs",
        ["tenant_id", sa.text("priority DESC"), "queued_at"],
        postgresql_where=sa.text("status = 'queued'"),
    )
    op.create_index(
        "ix_document_jobs_active_leases",
        "document_jobs",
        ["tenant_id", "lease_expires_at"],
        postgresql_where=sa.text("status = 'processing'"),
    )
    op.create_index(
        "ix_document_jobs_due_retry",
        "document_jobs",
        ["next_attempt_at"],
        postgresql_where=sa.text("status = 'retry_wait'"),
    )
    op.create_index(
        "ix_extraction_runs_active_leases",
        "extraction_runs",
        ["lease_expires_at"],
        postgresql_where=sa.text("status = 'running'"),
    )


def downgrade() -> None:
    # 只回滚约束与索引本身；Step 1 的修约 UPDATE 不可逆（见模块 docstring）——
    # downgrade 之后那些行仍是合法的 queued 行，不会变回崩溃前的状态。
    op.drop_index(
        "ix_extraction_runs_active_leases",
        table_name="extraction_runs",
        postgresql_where=sa.text("status = 'running'"),
    )
    op.drop_index(
        "ix_document_jobs_due_retry",
        table_name="document_jobs",
        postgresql_where=sa.text("status = 'retry_wait'"),
    )
    op.drop_index(
        "ix_document_jobs_active_leases",
        table_name="document_jobs",
        postgresql_where=sa.text("status = 'processing'"),
    )
    op.drop_index(
        "ix_document_jobs_dispatch",
        table_name="document_jobs",
        postgresql_where=sa.text("status = 'queued'"),
    )

    op.execute(
        "ALTER TABLE tenant_settings DROP CONSTRAINT ck_tenant_settings_extraction_concurrency_range"
    )
    op.execute(
        "ALTER TABLE document_jobs DROP CONSTRAINT ck_document_jobs_retry_wait_has_next_attempt"
    )
    op.execute("ALTER TABLE extraction_runs DROP CONSTRAINT ck_extraction_runs_running_has_lease")
    op.execute("ALTER TABLE document_jobs DROP CONSTRAINT ck_document_jobs_processing_has_lease")
