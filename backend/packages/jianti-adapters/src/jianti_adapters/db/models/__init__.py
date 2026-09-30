"""SQLAlchemy 模型的唯一入口。

Alembic 的 alembic/env.py 靠 ``import jianti_adapters.db.models`` 这一行让全部 40 张表
注册进 ``Base.metadata``——缺了它，autogenerate 不会报错，而是把整个 metadata 当成空的，
产出一份满屏 ``op.drop_table`` 的迁移。见 docs/rebuild/04 §4。

这里重导出每一个映射类，方便调用方写 ``from jianti_adapters.db.models import Question``
而不用记住它在哪个领域子模块。六个子模块互相不 import（import-linter 的
db-model-isolation 契约），跨领域外键在模型内部用字符串写
（如 ``ForeignKey("documents.id")``），由 SQLAlchemy 的 MetaData 惰性解析，
所以这里的导入顺序无关紧要。
"""

from jianti_adapters.db.base import Base
from jianti_adapters.db.models.bank import (
    Question,
    QuestionAsset,
    QuestionExtractionVariant,
    QuestionFolder,
    QuestionRegion,
    QuestionTag,
    Tag,
    TagCatalog,
    VariationCandidate,
    VariationRun,
)
from jianti_adapters.db.models.billing import ModelProfile, TenantQuota, TenantSettings, UsageRecord
from jianti_adapters.db.models.identity import AuditLog, Invitation, Tenant, TenantMember, User
from jianti_adapters.db.models.ingestion import (
    AnswerImport,
    Document,
    DocumentJob,
    DocumentSection,
    ExtractionRun,
    Page,
)
from jianti_adapters.db.models.papers import Paper, PaperFolder, PaperItem, PaperPresetVersion, PaperTemplate
from jianti_adapters.db.models.teaching import (
    Assignment,
    AssignmentClass,
    AssignmentItem,
    ClassStudent,
    ClassTeacher,
    CommentTemplate,
    GradingRun,
    MistakeBook,
    PracticeSession,
    Student,
    Submission,
    SubmissionAnswer,
    SubmissionScore,
    TeachingClass,
)

__all__ = [
    "AnswerImport",
    "Assignment",
    "AssignmentClass",
    "AssignmentItem",
    "AuditLog",
    "Base",
    "ClassStudent",
    "ClassTeacher",
    "CommentTemplate",
    "Document",
    "DocumentJob",
    "DocumentSection",
    "ExtractionRun",
    "GradingRun",
    "Invitation",
    "MistakeBook",
    "ModelProfile",
    "Page",
    "Paper",
    "PaperFolder",
    "PaperItem",
    "PaperPresetVersion",
    "PaperTemplate",
    "PracticeSession",
    "Question",
    "QuestionAsset",
    "QuestionExtractionVariant",
    "QuestionFolder",
    "QuestionRegion",
    "QuestionTag",
    "Student",
    "Submission",
    "SubmissionAnswer",
    "SubmissionScore",
    "Tag",
    "TagCatalog",
    "TeachingClass",
    "Tenant",
    "TenantMember",
    "TenantQuota",
    "TenantSettings",
    "UsageRecord",
    "User",
    "VariationCandidate",
    "VariationRun",
]
