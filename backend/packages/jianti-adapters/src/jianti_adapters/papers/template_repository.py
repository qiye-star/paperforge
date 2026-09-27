"""我的模板（D4/R22）的数据库读写：只服务教师自建（``kind = custom``）行——四个内置预设是

前端冻结数据（``@jianti/domain::PAPER_PRESETS``），不落在 ``paper_templates`` 表里。

规则本身很薄（同租户内不重名、按学科/学段过滤、按 ``updated_at`` 降序），没有单独的
``jianti_domains`` 模块——直接在这一层做，校验 + 落库风格照 ``jianti_adapters.bank.
folder_repository.FolderRepository``：一个只持有 ``session``/``tenant_id`` 的小类。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from jianti_adapters.db.models.papers import PaperTemplate
from jianti_core.errors import DuplicateNameError


class PaperTemplateRepository:
    def __init__(self, session: AsyncSession, tenant_id: UUID) -> None:
        self._session = session
        self._tenant_id = tenant_id

    async def get(self, template_id: UUID) -> PaperTemplate | None:
        return (
            await self._session.execute(
                select(PaperTemplate).where(
                    PaperTemplate.tenant_id == self._tenant_id, PaperTemplate.id == template_id
                )
            )
        ).scalar_one_or_none()

    async def list(self, *, subject: str | None, stage: str | None) -> list[PaperTemplate]:
        """按当前试卷的学科 / 学段过滤（R22：模板列表按试卷自己的学科/学段过滤），

        不传即不按该维度过滤。按 ``updated_at`` 降序（HTTP 契约 §4.1）。
        """
        stmt = select(PaperTemplate).where(PaperTemplate.tenant_id == self._tenant_id)
        if subject is not None:
            stmt = stmt.where(PaperTemplate.subject == subject)
        if stage is not None:
            stmt = stmt.where(PaperTemplate.stage == stage)
        stmt = stmt.order_by(PaperTemplate.updated_at.desc())
        return list((await self._session.execute(stmt)).scalars().all())

    async def _duplicate_exists(self, *, name: str, exclude_id: UUID | None) -> bool:
        # 与题库文件夹的同级重名不同：这里没有"同一位置"的树结构概念，唯一约束是
        # ``UniqueConstraint("tenant_id", "name")``（db/models/papers.py），是精确字符串比较
        # （不像 ``QuestionFolder`` 的重名判定那样按 ``func.lower()`` 大小写不敏感）。
        stmt = select(PaperTemplate.id).where(
            PaperTemplate.tenant_id == self._tenant_id, PaperTemplate.name == name
        )
        if exclude_id is not None:
            stmt = stmt.where(PaperTemplate.id != exclude_id)
        return (await self._session.execute(stmt.limit(1))).first() is not None

    async def ensure_name_available(self, *, name: str, exclude_id: UUID | None = None) -> None:
        """写之前先查一次同名——SQLite（api 测试）下也能拒（它不像题库文件夹那样需要

        并发锁：``paper_templates`` 没有"同一位置"的树形并发窗口，写前查一次 + 下面
        ``save()`` 兜底的 ``IntegrityError`` 翻译，两层已经足够。
        """
        if await self._duplicate_exists(name=name, exclude_id=exclude_id):
            raise DuplicateNameError("同名模板已存在")

    async def save(self, template: PaperTemplate) -> None:
        """落库（新建先 ``session.add(template)`` 再调这个；更新直接调这个）。

        ``ensure_name_available`` 已经在写之前查过一次；这里的 ``IntegrityError`` 只兜住
        真实并发（两个请求都通过了检查、都在写）时的竞态，翻译成同一个
        ``DuplicateNameError``，不泄漏原始数据库唯一约束消息。
        """
        try:
            await self._session.flush()
        except IntegrityError as exc:
            raise DuplicateNameError("同名模板已存在") from exc
