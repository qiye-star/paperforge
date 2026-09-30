"""字符串取值的唯一来源。每个 StrEnum 对应一张表的一个列，通过 db/types.py 的
``enum_col()`` 渲染成 VARCHAR + 具名 CHECK 约束（不是原生 PG ENUM，见该函数 docstring）。

取值全部从旧系统实测（见各枚举的来源注释），不是照 docs/rebuild/04 的描述臆造——
文档给的是"新增字段"清单，具体取值要去 lib/*.ts 的实际字符串字面量里找。

``ModelProtocol``/``ModelProfileScope``/``UsagePurpose``/``QuotaPeriod``/``QuotaOnExceed``
（billing 一节）是本文件里从别处 re-export 而不是本地定义的五个——见该节注释的详细理由。
``as`` 自我别名（``X as X``）是 mypy/ruff 公认的"这是一次有意的 re-export"写法，效果等价于
给整个模块维护一份 ``__all__``，但不需要把其余三十多个本地定义的类名也罗列进去。
"""

from __future__ import annotations

from enum import StrEnum

from jianti_domains.billing.quota import QuotaOnExceed as QuotaOnExceed
from jianti_domains.billing.quota import QuotaPeriod as QuotaPeriod
from jianti_domains.enums import AnswerMode as AnswerMode
from jianti_domains.enums import AnswerSource as AnswerSource
from jianti_domains.enums import AnswerStatus as AnswerStatus
from jianti_domains.enums import AssetKind as AssetKind
from jianti_domains.enums import AssetRole as AssetRole
from jianti_domains.enums import AssetSource as AssetSource
from jianti_domains.enums import AssignmentStatus as AssignmentStatus
from jianti_domains.enums import CommentTemplateKind as CommentTemplateKind
from jianti_domains.enums import ContentKind as ContentKind
from jianti_domains.enums import DocumentJobStatus as DocumentJobStatus
from jianti_domains.enums import DocumentStatus as DocumentStatus
from jianti_domains.enums import ExtractionAgreement as ExtractionAgreement
from jianti_domains.enums import ExtractionRunStatus as ExtractionRunStatus
from jianti_domains.enums import ExtractionVariantSource as ExtractionVariantSource
from jianti_domains.enums import GradedBy as GradedBy
from jianti_domains.enums import LooseImageReason as LooseImageReason
from jianti_domains.enums import LooseImageStatus as LooseImageStatus
from jianti_domains.enums import MaterialOrigin as MaterialOrigin
from jianti_domains.enums import MistakeSource as MistakeSource
from jianti_domains.enums import PracticeMode as PracticeMode
from jianti_domains.enums import QuestionStatus as QuestionStatus
from jianti_domains.enums import QuestionType as QuestionType
from jianti_domains.enums import QuestionVisibility as QuestionVisibility
from jianti_domains.enums import RegionPart as RegionPart
from jianti_domains.enums import RegionSource as RegionSource
from jianti_domains.enums import RetryQuestionMode as RetryQuestionMode
from jianti_domains.enums import RetryReveal as RetryReveal
from jianti_domains.enums import SubmissionStatus as SubmissionStatus
from jianti_domains.enums import TagSource as TagSource
from jianti_domains.enums import VariationCandidateStatus as VariationCandidateStatus
from jianti_domains.enums import VariationDiagramMode as VariationDiagramMode
from jianti_domains.enums import VariationQualityMode as VariationQualityMode
from jianti_domains.enums import VariationReviewStatus as VariationReviewStatus
from jianti_domains.enums import VariationRunStatus as VariationRunStatus
from jianti_domains.model_calls import ModelProfileScope as ModelProfileScope
from jianti_domains.model_calls import ModelProtocol as ModelProtocol
from jianti_domains.model_calls import UsagePurpose as UsagePurpose


# ── identity ────────────────────────────────────────────────────────────
class TenantKind(StrEnum):
    """docs/rebuild/04 决策 1：新增 platform，用于承载平台公共题库这一整租户，
    而不是让 tenant_id 在部分表上可空。"""

    SCHOOL = "school"
    PERSONAL = "personal"
    PLATFORM = "platform"


class TenantStatus(StrEnum):
    ACTIVE = "active"
    DISABLED = "disabled"


class UserPool(StrEnum):
    """docs/rebuild/05：区分业务池与运营池，是 00-ROADMAP.md 风险 R2 的数据层落点。"""

    BIZ = "biz"
    OPS = "ops"


class UserStatus(StrEnum):
    ACTIVE = "active"
    DISABLED = "disabled"


class MembershipRole(StrEnum):
    """docs/rebuild/01 §2.1 角色标识符。platform_admin 不出现在这里——
    运营用户没有 tenant_members 行（见 users 表注释）。"""

    SCHOOL_ADMIN = "school_admin"
    TEACHER = "teacher"
    STUDENT = "student"


class MembershipStatus(StrEnum):
    ACTIVE = "active"
    INVITED = "invited"
    DISABLED = "disabled"


class InvitationStatus(StrEnum):
    """阶段 14 R6：教师/学生邀请的生命周期。pending 才能被接受；同租户同邮箱至多一条 pending。"""

    PENDING = "pending"
    ACCEPTED = "accepted"
    REVOKED = "revoked"
    EXPIRED = "expired"


class PaperPresetVersionStatus(StrEnum):
    """阶段 14 R6：试卷版式预设的版本状态（运营发布，线上只读 published 的最大 version）。"""

    DRAFT = "draft"
    PUBLISHED = "published"
    RETIRED = "retired"


# ── ingestion ───────────────────────────────────────────────────────────
class AnswerImportStatus(StrEnum):
    """db/schema.ts 默认值 'processing'；db/bootstrap.ts 崩溃修复 #13 处理卡在
    processing 的行——三态与 extraction_runs 系同构。"""

    PROCESSING = "processing"
    COMPLETE = "complete"
    FAILED = "failed"


# ── papers ──────────────────────────────────────────────────────────────
class PaperTemplateKind(StrEnum):
    """db/schema.ts 默认值 'custom'；决策 16：模板工作室降级为固定预设。"""

    BUILTIN = "builtin"
    CUSTOM = "custom"


# ── teaching ────────────────────────────────────────────────────────────
#
# AssignmentStatus / AnswerMode / SubmissionStatus / GradedBy / MistakeSource / PracticeMode
# 在 docs/plan/13 上提到 jianti_domains.enums（teaching/ 的规则层要引用），文件顶部 re-export。
class ClassTeacherRole(StrEnum):
    """docs/rebuild/04 新增 class_teachers（多教师任教同一班级）。"""

    LEAD = "lead"
    ASSISTANT = "assistant"


# ── billing ─────────────────────────────────────────────────────────────
#
# ModelProtocol / ModelProfileScope / UsagePurpose 是文件顶部 re-export 的三个名字
# （见模块 docstring）；这里只放这一节剩下的本地定义。


class ModelTestStatus(StrEnum):
    """app/api/model-profiles/test/route.ts 实测取值。"""

    SUCCESS = "success"
    FAILED = "failed"


# QuotaPeriod/QuotaOnExceed 是本文件顶部 re-export 的另外两个名字（见模块 docstring）；
# 定义在 jianti_domains.billing.quota，不在顶层 model_calls.py——它们不出现在 ModelPort
# 的签名里，不需要顶层放置，billing 子包内部就是自然归属；adapters 可以合法 import 任意
# 一个具体领域子包，不受 domain-isolation 契约约束（那条契约只管六个 jianti_domains.<domain>
# 互不 import，不管 jianti_adapters 单向 import 它们）。


class TeacherMode(StrEnum):
    """db/schema.ts app_settings.teacherMode 默认值 'personal'；backend/CLAUDE.md 与
    docs/rebuild 多处提到的 personal vs school-style 多班级模式。"""

    PERSONAL = "personal"
    SCHOOL = "school"
