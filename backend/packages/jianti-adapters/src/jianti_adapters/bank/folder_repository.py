"""题库文件夹的数据库读写（docs/rebuild/11 Task 6）。

规则（8 层深度、名称规范化、环检测）在 ``jianti_domains.bank.folders``，这里只做取数与落库：

- ``load_parents``：整张 ``(id, parent_id)`` 表读进内存，供规则层算深度/查环——租户的文件夹很少
  （brief 原话），不写递归 CTE。
- ``ensure_name_available``：创建/改名前查同级重名（``func.lower(name) == name.lower()``，
  ASCII 大小写不敏感，排除自身）。
- ``question_count``：``QuestionFolderOut.questionCount`` 用的直属**卡片**数——「卡片」＝不在
  合并组里的题 + 各组主版本（10f §4.3），「在题库里」＝``status = approved`` 且所属文档
  ``status = complete``（R25）。这条判定与 ``routers/questions.py:363-391`` 的
  ``listQuestions`` 卡片谓词是同一个口径，**这里先各自维护一份私有实现**——Task 7 会把它抽成
  两边共用的 helper（brief 明确交代不在本任务重构 ``routers/questions.py``）。
- ``has_children_or_questions``：删除前置校验，数的是**任何状态**的题（不止卡片、不止在题库
  里的），因为 ``questions.folder_id`` 是 ``ON DELETE SET NULL``——数据库不会替我们拦「文件夹
  只挂着题」这种情况，必须应用层查一次。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import exists, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.enums import DocumentStatus, QuestionStatus
from jianti_adapters.db.models.bank import Question, QuestionFolder, QuestionMergeGroup
from jianti_adapters.db.models.ingestion import Document
from jianti_core.errors import DuplicateNameError

#: 根级并发建同名的兜底（没有父文件夹行可锁）：按租户的 PostgreSQL 咨询锁。SQLite（api 测试）
#: 没有这两个函数，仅在真实 PostgreSQL（``lock_for_write`` 会先判方言）下执行——见该方法的说明与
#: 任务报告里记的裁定。
#:
#: 用 ``hashtextextended(text, 0)``（64 位）而不是 ``hashtext(text)``（32 位）——与
#: ``jianti_adapters.queue.lease._ADVISORY_LOCK_SQL`` 解决同一类「按租户串行化」问题时的取舍
#: 一致：32 位哈希把两个不相干的租户撞到同一把锁键上的概率高得多。锁键额外加
#: ``"question_folders:"`` 前缀——``lease.py`` 锁的是裸 ``tenant_id::text``，这里如果也锁裸
#: ``tenant_id``，两套本该独立的锁语义（识题队列的调度容量 vs. 文件夹同级重名）会共用同一个
#: 咨询锁键空间，一边持锁时会不必要地卡住另一边。
_ROOT_ADVISORY_LOCK_SQL = text(
    "SELECT pg_advisory_xact_lock(hashtextextended('question_folders:' || :tenant_id, 0))"
)


class FolderRepository:
    """文件夹的租户作用域读写。子类模式与 ``jianti_adapters.bank.question_groups`` 里的自由函数
    风格不同——这里状态只有 ``session``/``tenant_id`` 两项，用一个小类比一路 ``tenant_id=...``
    关键字传参更省事，同 ``jianti_api.routers.tags._QuestionRepository`` 的形状。
    """

    def __init__(self, session: AsyncSession, tenant_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id

    async def get(self, folder_id: UUID) -> QuestionFolder | None:
        return (
            await self._session.execute(
                select(QuestionFolder).where(
                    QuestionFolder.tenant_id == self._tenant_id, QuestionFolder.id == folder_id
                )
            )
        ).scalar_one_or_none()

    async def load_parents(self) -> dict[UUID, UUID | None]:
        """本租户全部文件夹的 ``id -> parent_id``——规则层算深度/查环用。"""
        rows = (
            await self._session.execute(
                select(QuestionFolder.id, QuestionFolder.parent_id).where(
                    QuestionFolder.tenant_id == self._tenant_id
                )
            )
        ).all()
        return {folder_id: parent_id for folder_id, parent_id in rows}

    async def lock_for_write(self, parent_id: UUID | None) -> None:
        """建文件夹 / 改名移动前的并发保护，防止两个事务都读到「还没有重名」就都写入成功。

        非根（``parent_id`` 不为空）：锁父文件夹行本身（``SELECT ... FOR UPDATE``）——
        SQLite 编译这条子句时静默丢弃（已实测不报错、就是不加锁），真实 PostgreSQL 才会真的
        用行锁把同一位置的并发创建/改名串行化。两边都能跑，行为差异只在 PostgreSQL 生效。

        根（``parent_id is None``）：没有行可锁，改用按租户的 PostgreSQL 咨询锁
        （``pg_advisory_xact_lock(hashtextextended('question_folders:' || tenant_id, 0))``，
        64 位哈希 + 独立命名空间，见 ``_ROOT_ADVISORY_LOCK_SQL`` 的说明）；先判方言，非
        PostgreSQL（api 测试的 SQLite）直接跳过——根级并发去重因此只在 ``tests/integration``
        打真实 Postgres 时生效，这是本任务记的裁定（见任务报告「并发」一节）。
        """
        if parent_id is not None:
            await self._session.execute(
                select(QuestionFolder.id)
                .where(QuestionFolder.tenant_id == self._tenant_id, QuestionFolder.id == parent_id)
                .with_for_update()
            )
            return
        if self._session.get_bind().dialect.name == "postgresql":
            await self._session.execute(_ROOT_ADVISORY_LOCK_SQL, {"tenant_id": str(self._tenant_id)})

    async def _duplicate_sibling_exists(
        self, *, parent_id: UUID | None, name: str, exclude_id: UUID | None
    ) -> bool:
        stmt = select(QuestionFolder.id).where(
            QuestionFolder.tenant_id == self._tenant_id,
            func.lower(QuestionFolder.name) == name.lower(),
        )
        stmt = stmt.where(
            QuestionFolder.parent_id.is_(None) if parent_id is None else QuestionFolder.parent_id == parent_id
        )
        if exclude_id is not None:
            stmt = stmt.where(QuestionFolder.id != exclude_id)
        return (await self._session.execute(stmt.limit(1))).first() is not None

    async def ensure_name_available(
        self, *, parent_id: UUID | None, name: str, exclude_id: UUID | None = None
    ) -> None:
        """同级（同一个 ``parent_id``）不能有重名（ASCII 大小写不敏感），``exclude_id`` 排除自身。"""
        if await self._duplicate_sibling_exists(parent_id=parent_id, name=name, exclude_id=exclude_id):
            raise DuplicateNameError("同一位置已有同名文件夹")

    async def question_count(self, folder_id: UUID) -> int:
        """直属**卡片**数：不在合并组里的题 + 各组主版本，且「在题库里」（见模块 docstring）。

        与 ``routers/questions.py::list_questions`` 的卡片谓词是同一个形状（``or_(merge_group_id
        IS NULL, 是主版本)``），Task 7 会抽成共享 helper，这里先各自维护一份。
        """
        stmt = (
            select(func.count())
            .select_from(Question)
            .join(Document, Document.id == Question.document_id)
            .where(
                Question.tenant_id == self._tenant_id,
                Question.folder_id == folder_id,
                Question.status == QuestionStatus.APPROVED,
                Document.status == DocumentStatus.COMPLETE,
                or_(
                    Question.merge_group_id.is_(None),
                    exists(
                        select(QuestionMergeGroup.id).where(
                            QuestionMergeGroup.id == Question.merge_group_id,
                            QuestionMergeGroup.main_question_id == Question.id,
                        )
                    ),
                ),
            )
        )
        return int((await self._session.execute(stmt)).scalar_one())

    async def has_children_or_questions(self, folder_id: UUID) -> bool:
        """删除前置校验：有子文件夹，或有**任何状态**的题（不限于卡片/题库里的题）。"""
        has_child = (
            await self._session.execute(
                select(QuestionFolder.id)
                .where(QuestionFolder.tenant_id == self._tenant_id, QuestionFolder.parent_id == folder_id)
                .limit(1)
            )
        ).first() is not None
        if has_child:
            return True
        has_question = (
            await self._session.execute(
                select(Question.id)
                .where(Question.tenant_id == self._tenant_id, Question.folder_id == folder_id)
                .limit(1)
            )
        ).first() is not None
        return has_question
