"""试卷文件夹（卷库）的数据库读写（docs/plan/12 Task 3）。

规则（8 层深度、名称规范化、环检测）在顶层 ``jianti_domains.folder_tree``（题库与卷库共用同一套，
调用方传 ``scope_label="卷库"``），这里只做取数与落库。结构照抄
``jianti_adapters.bank.folder_repository.FolderRepository``，两处不同：

- 没有「卡片」概念——``papers`` 表不像 ``questions`` 有审核状态，``paper_count`` 就是直属
  ``papers.folder_id`` 指向本文件夹的行数，不需要 ``card_condition``/``in_bank_condition``
  那样的谓词组合。
- 非空校验（``has_children_or_papers``）同理，只看「有子文件夹」或「有任意一份试卷指向它」，
  不区分状态（``papers`` 本身没有状态列）。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import func, literal, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.papers import Paper, PaperFolder
from jianti_core.errors import DuplicateNameError

#: 根级并发建同名的兜底（没有父文件夹行可锁）：按租户的 PostgreSQL 咨询锁，与
#: ``jianti_adapters.bank.folder_repository`` 同一套取舍（64 位哈希 + 独立锁键命名空间，
#: 见该模块的说明）。锁键前缀改成 ``"paper_folders:"``——与题库文件夹、识题队列调度各自的
#: 咨询锁键空间互不相干，一边持锁不会不必要地卡住另一边。
_ROOT_ADVISORY_LOCK_SQL = text(
    "SELECT pg_advisory_xact_lock(hashtextextended('paper_folders:' || :tenant_id, 0))"
)


class FolderRepository:
    """卷库文件夹的租户作用域读写。"""

    def __init__(self, session: AsyncSession, tenant_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id

    async def get(self, folder_id: UUID) -> PaperFolder | None:
        return (
            await self._session.execute(
                select(PaperFolder).where(
                    PaperFolder.tenant_id == self._tenant_id, PaperFolder.id == folder_id
                )
            )
        ).scalar_one_or_none()

    async def load_parents(self) -> dict[UUID, UUID | None]:
        """本租户全部文件夹的 ``id -> parent_id``——规则层算深度/查环用。"""
        rows = (
            await self._session.execute(
                select(PaperFolder.id, PaperFolder.parent_id).where(
                    PaperFolder.tenant_id == self._tenant_id
                )
            )
        ).all()
        return {folder_id: parent_id for folder_id, parent_id in rows}

    async def lock_for_write(self, parent_id: UUID | None) -> None:
        """建文件夹 / 改名移动前的并发保护——与 ``jianti_adapters.bank.folder_repository.

        FolderRepository.lock_for_write`` 同一套取舍：非根锁父文件夹行本身
        （``SELECT ... FOR UPDATE``，SQLite 静默丢弃这个子句、真实 PostgreSQL 才生效）；
        根级没有行可锁，改用按租户的 PostgreSQL 咨询锁，非 PostgreSQL 方言直接跳过。
        """
        if parent_id is not None:
            await self._session.execute(
                select(PaperFolder.id)
                .where(PaperFolder.tenant_id == self._tenant_id, PaperFolder.id == parent_id)
                .with_for_update()
            )
            return
        if self._session.get_bind().dialect.name == "postgresql":
            await self._session.execute(_ROOT_ADVISORY_LOCK_SQL, {"tenant_id": str(self._tenant_id)})

    async def _duplicate_sibling_exists(
        self, *, parent_id: UUID | None, name: str, exclude_id: UUID | None
    ) -> bool:
        # 两边都在 DB 里 lower——见 bank/folder_repository.py 同名方法的说明（B-Minor-2）。
        stmt = select(PaperFolder.id).where(
            PaperFolder.tenant_id == self._tenant_id,
            func.lower(PaperFolder.name) == func.lower(literal(name)),
        )
        stmt = stmt.where(
            PaperFolder.parent_id.is_(None) if parent_id is None else PaperFolder.parent_id == parent_id
        )
        if exclude_id is not None:
            stmt = stmt.where(PaperFolder.id != exclude_id)
        return (await self._session.execute(stmt.limit(1))).first() is not None

    async def ensure_name_available(
        self, *, parent_id: UUID | None, name: str, exclude_id: UUID | None = None
    ) -> None:
        """同级（同一个 ``parent_id``）不能有重名（ASCII 大小写不敏感），``exclude_id`` 排除自身。"""
        if await self._duplicate_sibling_exists(parent_id=parent_id, name=name, exclude_id=exclude_id):
            raise DuplicateNameError("同一位置已有同名文件夹")

    async def paper_count(self, folder_id: UUID) -> int:
        """直属这个文件夹的试卷数（``papers.folder_id`` 指向它，没有状态区分）。"""
        stmt = select(func.count()).select_from(Paper).where(
            Paper.tenant_id == self._tenant_id, Paper.folder_id == folder_id
        )
        return int((await self._session.execute(stmt)).scalar_one())

    async def has_children_or_papers(self, folder_id: UUID) -> bool:
        """删除前置校验：有子文件夹，或有任意一份试卷指向它。"""
        has_child = (
            await self._session.execute(
                select(PaperFolder.id)
                .where(PaperFolder.tenant_id == self._tenant_id, PaperFolder.parent_id == folder_id)
                .limit(1)
            )
        ).first() is not None
        if has_child:
            return True
        has_paper = (
            await self._session.execute(
                select(Paper.id)
                .where(Paper.tenant_id == self._tenant_id, Paper.folder_id == folder_id)
                .limit(1)
            )
        ).first() is not None
        return has_paper
