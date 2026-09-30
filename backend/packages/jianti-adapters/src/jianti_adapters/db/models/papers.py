"""papers：试卷、试卷文件夹、组卷项、模板。移植自 db/schema.ts 的 paper_folders /
papers / paper_items / paper_templates（docs/rebuild/04 §2.4）。

决策 16：模板工作室（55 参数调节器）不做，paper_templates.config_json 的自由结构
简化为 preset_key + 少量可调项。
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from sqlalchemy import CheckConstraint, ForeignKey, Index, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from jianti_adapters.db.base import Base
from jianti_adapters.db.enums import PaperPresetVersionStatus, PaperTemplateKind
from jianti_adapters.db.mixins import CreatedByMixin, TenantScoped, TimestampMixin, UUIDPrimaryKey
from jianti_adapters.db.types import SCORE, enum_col


class PaperFolder(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    __tablename__ = "paper_folders"

    parent_id: Mapped[UUID | None] = mapped_column(ForeignKey("paper_folders.id", ondelete="RESTRICT"))
    name: Mapped[str]

    __table_args__ = (Index("ix_paper_folders_tenant_id_parent_id", "tenant_id", "parent_id"),)


class Paper(UUIDPrimaryKey, TenantScoped, CreatedByMixin, TimestampMixin, Base):
    __tablename__ = "papers"

    folder_id: Mapped[UUID | None] = mapped_column(ForeignKey("paper_folders.id", ondelete="SET NULL"))
    title: Mapped[str]
    subtitle: Mapped[str | None]
    settings: Mapped[dict[str, Any]] = mapped_column(default=dict)

    __table_args__ = (
        Index("ix_papers_tenant_id_created_at", "tenant_id", "created_at"),
        Index("ix_papers_tenant_id_folder_id_updated_at", "tenant_id", "folder_id", "updated_at"),
    )


class PaperItem(TenantScoped, Base):
    """组卷项：一张试卷里的一道题及其顺序与分值。``question_id`` 是 RESTRICT——

    已被组卷引用的题目不能删（docs/rebuild/04 §4.4）。
    """

    __tablename__ = "paper_items"

    paper_id: Mapped[UUID] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"), primary_key=True)
    question_id: Mapped[UUID] = mapped_column(
        ForeignKey("questions.id", ondelete="RESTRICT"), primary_key=True
    )
    position: Mapped[int]
    score: Mapped[Any] = mapped_column(SCORE, default=0)
    #: 板块归属（docs/plan/12 R2）：题目顺序、分值、所属板块只存这张表，不再像旧版在
    #: settings 里也存一份。
    section_id: Mapped[str] = mapped_column(String(40))

    __table_args__ = (
        UniqueConstraint("paper_id", "position", name="uq_paper_items_paper_id_position"),
    )


class PaperTemplate(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    __tablename__ = "paper_templates"

    name: Mapped[str]
    subject: Mapped[str]
    stage: Mapped[str]
    kind: Mapped[PaperTemplateKind] = mapped_column(
        enum_col(PaperTemplateKind, "paper_templates_kind"), default=PaperTemplateKind.CUSTOM
    )
    description: Mapped[str] = mapped_column(default="")
    #: 决策 16：固定预设的标识符，取代旧系统 config_json 的自由结构。
    preset_key: Mapped[str]
    #: 少量可调项（页边距、字号档位等有限枚举），不是任意 JSON 树。
    adjustables: Mapped[dict[str, Any]] = mapped_column(default=dict)

    __table_args__ = (
        Index("ix_paper_templates_tenant_id_subject_stage", "tenant_id", "subject", "stage"),
        UniqueConstraint("tenant_id", "name"),
    )



class PaperPresetVersion(UUIDPrimaryKey, TenantScoped, TimestampMixin, Base):
    """阶段 14 R6：试卷版式预设的版本化定义。挂在平台租户下；``key`` 取 ``PaperPreset`` 的值。"""

    __tablename__ = "paper_preset_versions"

    key: Mapped[str] = mapped_column(String(32))
    version: Mapped[int]
    definition: Mapped[dict[str, Any]] = mapped_column(default=dict)
    status: Mapped[PaperPresetVersionStatus] = mapped_column(
        enum_col(PaperPresetVersionStatus, "paper_preset_versions_status"),
        default=PaperPresetVersionStatus.DRAFT,
    )
    note: Mapped[str | None] = mapped_column(Text())
    created_by: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))

    __table_args__ = (
        UniqueConstraint("tenant_id", "key", "version"),
        CheckConstraint("version >= 1", name="version_positive"),
    )
