"""字符串取值的唯一来源。每个 StrEnum 对应一张表的一个列，通过 db/types.py 的
``enum_col()`` 渲染成 VARCHAR + 具名 CHECK 约束（不是原生 PG ENUM，见该函数 docstring）。

取值全部从旧系统实测（见各枚举的来源注释），不是照 docs/rebuild/04 的描述臆造——
文档给的是"新增字段"清单，具体取值要去 lib/*.ts 的实际字符串字面量里找。
"""

from __future__ import annotations

from enum import StrEnum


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


# ── ingestion ───────────────────────────────────────────────────────────
class DocumentStatus(StrEnum):
    """lib/types.ts:66 逐字移植。"""

    UPLOADING = "uploading"
    EXTRACTING = "extracting"
    REVIEWING = "reviewing"
    COMPLETE = "complete"
    FAILED = "failed"


class ContentKind(StrEnum):
    """docs/rebuild/08b：决策 21。由 detect_content_kind() 在识题时自动判定。"""

    WITH_ANSWERS = "with_answers"
    QUESTIONS_ONLY = "questions_only"
    ANSWERS_ONLY = "answers_only"


class ExtractionRunStatus(StrEnum):
    """lib/extraction-run.ts + lib/extraction-queue.ts 实测的 extraction_runs.status 取值。"""

    QUEUED = "queued"
    RUNNING = "running"
    RETRY_WAIT = "retry_wait"
    PAUSED = "paused"
    COMPLETE = "complete"
    FAILED = "failed"


class DocumentJobStatus(StrEnum):
    """lib/extraction-queue.ts + lib/document-finalization.ts 实测的 document_jobs.status 取值。"""

    QUEUED = "queued"
    PROCESSING = "processing"
    RETRY_WAIT = "retry_wait"
    PAUSED = "paused"
    COMPLETE = "complete"
    FAILED = "failed"


class AnswerImportStatus(StrEnum):
    """db/schema.ts 默认值 'processing'；db/bootstrap.ts 崩溃修复 #13 处理卡在
    processing 的行——三态与 extraction_runs 系同构。"""

    PROCESSING = "processing"
    COMPLETE = "complete"
    FAILED = "failed"


# ── bank ────────────────────────────────────────────────────────────────
class QuestionType(StrEnum):
    """lib/types.ts:13 逐字移植。"""

    SINGLE = "single"
    MULTIPLE = "multiple"
    FILL = "fill"
    ANSWER = "answer"


class QuestionStatus(StrEnum):
    """lib/types.ts:57 逐字移植。"""

    PENDING = "pending"
    APPROVED = "approved"
    NEEDS_ATTENTION = "needs_attention"


class QuestionVisibility(StrEnum):
    """docs/rebuild/01 §2.2：个人题库 / 校本题库 / 平台公共题库三层。"""

    PRIVATE = "private"
    SCHOOL = "school"
    PUBLIC = "public"


class AnswerStatus(StrEnum):
    """决策 21：questions_only 文档入库的题目标记 missing，答案补录后翻正。"""

    PRESENT = "present"
    MISSING = "missing"


class VariationReviewStatus(StrEnum):
    """lib/types.ts:17，双 Agent 审校（生成器 → 规则检查 → 独立审校模型）的结论。"""

    RULES_PASSED = "rules_passed"
    PASSED = "passed"
    REVISED = "revised"


class AssetKind(StrEnum):
    """lib/types.ts:25 逐字移植。"""

    FIGURE = "figure"
    TABLE = "table"
    GRAPH = "graph"


class AssetRole(StrEnum):
    """决策 20：从 question|answer 扩展为 question|option|answer，支撑图片选项。"""

    QUESTION = "question"
    OPTION = "option"
    ANSWER = "answer"


class AssetSource(StrEnum):
    """docs/rebuild/08b：决策 19。优先从 PDF 的 XObject 直接提取，矢量图走渲染裁剪回退。"""

    PDF_XOBJECT = "pdf_xobject"
    RENDERED_CROP = "rendered_crop"


class ExtractionVariantSource(StrEnum):
    """docs/rebuild/08b：决策 17 双路解析的两条路径。"""

    TEXT = "text"
    VISION = "vision"


class ExtractionAgreement(StrEnum):
    """docs/rebuild/08b：双路交叉校验的一致性结论，both_agree 才自动入库。"""

    BOTH_AGREE = "both_agree"
    CONFLICT = "conflict"
    VISION_ONLY = "vision_only"
    TEXT_ONLY = "text_only"
    VISION_SINGLE = "vision_single"


class AnswerSource(StrEnum):
    """docs/rebuild/08b：路径 A 从解析文字里反推出的答案标记为 inferred，
    权重低于路径 B 从图形标注直接读出的答案。"""

    ORIGINAL = "original"
    INFERRED = "inferred"


class VariationQualityMode(StrEnum):
    """app/api/questions/[questionId]/variations/route.ts 实测取值。"""

    QUICK = "quick"
    REVIEWED = "reviewed"


class VariationRunStatus(StrEnum):
    """docs/rebuild/11 §3：generating/awaiting_teacher/complete/cancelled/failed 在旧系统
    实测存在（app/api/questions/[questionId]/variations/route.ts,
    app/api/variation-runs/[runId]/accept/route.ts）；validating/reviewing 是新系统为双
    Agent 管道拆出的中间态，供进度展示——旧系统的生成过程是进程内同步跑完，不持久化这两态。
    """

    GENERATING = "generating"
    VALIDATING = "validating"
    REVIEWING = "reviewing"
    AWAITING_TEACHER = "awaiting_teacher"
    COMPLETE = "complete"
    CANCELLED = "cancelled"
    FAILED = "failed"


class VariationCandidateStatus(StrEnum):
    """app/api/variation-runs/[runId]/accept/route.ts 实测取值。"""

    AWAITING_TEACHER = "awaiting_teacher"
    ACCEPTED = "accepted"
    REJECTED = "rejected"


# ── papers ──────────────────────────────────────────────────────────────
class PaperTemplateKind(StrEnum):
    """db/schema.ts 默认值 'custom'；决策 16：模板工作室降级为固定预设。"""

    BUILTIN = "builtin"
    CUSTOM = "custom"


# ── teaching ────────────────────────────────────────────────────────────
class ClassTeacherRole(StrEnum):
    """docs/rebuild/04 新增 class_teachers（多教师任教同一班级）。"""

    LEAD = "lead"
    ASSISTANT = "assistant"


class AssignmentStatus(StrEnum):
    """lib/school-workflow.ts 实测取值（draft/active/closed）。"""

    DRAFT = "draft"
    ACTIVE = "active"
    CLOSED = "closed"


class AnswerMode(StrEnum):
    """docs/rebuild/04 §2.5 新增字段，对应决策 5 的四选项之三（在线作答/拍照上传/两者）。"""

    ONLINE = "online"
    PHOTO = "photo"
    BOTH = "both"


class SubmissionStatus(StrEnum):
    """lib/school-workflow.ts 实测 assigned/graded；submitted 是本阶段为决策 5 的在线作答/
    拍照上传新增的中间态（学生已交、AI/教师尚未评分），13 阶段可能进一步扩展。"""

    ASSIGNED = "assigned"
    SUBMITTED = "submitted"
    GRADED = "graded"


class GradedBy(StrEnum):
    """docs/rebuild/04 §2.5 新增字段：谁给的这个分数。"""

    AUTO = "auto"
    AI = "ai"
    TEACHER = "teacher"


# ── billing ─────────────────────────────────────────────────────────────
class ModelProtocol(StrEnum):
    """lib/model-protocols.ts 逐字移植。旧系统的 'openai-compatible' 别名
    （normalizeModelProtocol 里归一化为 openai-chat-completions）不带入新系统，
    存量数据不迁移（决策 3），新写入一律用这三个规范值。"""

    OPENAI_CHAT_COMPLETIONS = "openai-chat-completions"
    OPENAI_RESPONSES = "openai-responses"
    ANTHROPIC_MESSAGES = "anthropic-messages"


class ModelProfileScope(StrEnum):
    """docs/rebuild/04 §2.6：决策 9「平台统一供给 + 允许自带 Key」的数据层落点。"""

    PLATFORM = "platform"
    TENANT = "tenant"
    PERSONAL = "personal"


class ModelTestStatus(StrEnum):
    """app/api/model-profiles/test/route.ts 实测取值。"""

    SUCCESS = "success"
    FAILED = "failed"


class UsagePurpose(StrEnum):
    """lib/model-usage.ts 实测 page_extraction/variation_generation/variation_review；
    submission_grading 是本阶段为 13 阶段 AI 批改预留的列值，本阶段不产生该值的行。

    ``CONNECTION_TEST``——07 阶段新增（迁移 0004），字面量取自旧系统
    ``app/api/model-profiles/test/route.ts:36`` 的 ``purpose: "connection_test"``，
    不是 docs/rebuild/07 §4.3 文档里的速记名 ``probe``。连接测试确实写用量：它是一次真实
    花钱的多模态调用，且 07 是唯一一个同时有用量生产者（这里）和消费者
    （``/usage``、``reprice``）的阶段——不写的话本阶段交付的计量管线没有真实数据可用。
    ``answer_import``/``question_reextract``（文档同一节列出的另外两个）推迟到实际产生
    这两类用量的 08b/11 阶段各自加一条迁移；旧系统的 ``other`` 兜底值永不加入——新实现
    调用处传的是类型化的 ``UsagePurpose``，兜底值只会让这条 CHECK 约束形同虚设。
    """

    PAGE_EXTRACTION = "page_extraction"
    VARIATION_GENERATION = "variation_generation"
    VARIATION_REVIEW = "variation_review"
    SUBMISSION_GRADING = "submission_grading"
    CONNECTION_TEST = "connection_test"


class QuotaPeriod(StrEnum):
    DAY = "day"
    MONTH = "month"


class QuotaOnExceed(StrEnum):
    BLOCK = "block"
    WARN = "warn"


class TeacherMode(StrEnum):
    """db/schema.ts app_settings.teacherMode 默认值 'personal'；backend/CLAUDE.md 与
    docs/rebuild 多处提到的 personal vs school-style 多班级模式。"""

    PERSONAL = "personal"
    SCHOOL = "school"
