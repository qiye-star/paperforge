"""共享枚举（domain-isolation 契约只约束六个 jianti_domains.<domain> 子包互不 import，
顶层兄弟模块六领域皆可合法 import）。

取值全部从旧系统实测（见各枚举的来源注释），不是照 docs/rebuild/04 的描述臆造——
文档给的是"新增字段"清单，具体取值要去 lib/*.ts 的实际字符串字面量里找。"""

from __future__ import annotations

from enum import StrEnum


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


class RegionSource(StrEnum):
    """docs/rebuild/10d §1.2（决策 29）：``question_regions`` 的来源。

    ``auto_text`` 由路径 A 的题目位置生成（确定性）；``auto_vision`` 是扫描件上模型估算的
    y 范围（虚线框，只用于核对）；``manual`` 是教师在审核台上画的或拖过的框——重新识别
    永不覆盖 ``manual``。
    """

    AUTO_TEXT = "auto_text"
    AUTO_VISION = "auto_vision"
    MANUAL = "manual"


class RegionPart(StrEnum):
    """docs/rebuild/10e §2.1（决策 35）：``question_regions`` 的一段属于题面还是答案区。

    与路径 A 的 ``spans[*].part`` 是同一组取值（``ingestion.schema.SpanPart`` 就是它）——
    路径 A 算出的每一段原样落成一行 region。``question`` 是题干 + 选项，``answer`` 是正确答案 +
    答案解析；一题在同一页上至多各一段（唯一约束 ``(question_id, page_number, part)``）。
    """

    QUESTION = "question"
    ANSWER = "answer"


class LooseImageStatus(StrEnum):
    """docs/rebuild/10e §2.1（决策 31/33）：待绑定图片的处理状态。

    ``pending`` 还没处理（阻断入库）；``bound`` 已绑到一道题或一则共用材料；``ignored`` 教师判定
    不是题目内容（广告、装饰图）。后两者是教师的决定，重新识别不重置。
    """

    PENDING = "pending"
    BOUND = "bound"
    IGNORED = "ignored"


class LooseImageReason(StrEnum):
    """docs/rebuild/10e §1.2：路径 A 为什么把这张图判成空档（不自动归属任何一题）。

    ``after_answer``：上一题的答案/解析已经结束、下一题题号之前；``cued_next_stem``：纯试卷里
    上一题文字之后、下一题题干带引用提示词；``section_leading``：节首、不在任何共用材料范围里。
    """

    AFTER_ANSWER = "after_answer"
    CUED_NEXT_STEM = "cued_next_stem"
    SECTION_LEADING = "section_leading"


class MaterialOrigin(StrEnum):
    """docs/rebuild/10d §三（决策 26）：路径 A 从哪种版面信号认出这则共用材料。

    ``leading``：节内第一个题号之前的正文；``instruction``：英语卷「Read the following passage…
    Question 25-27」这类显式说明（成员范围由说明给出）；``between``：答案区之后、下一个题号之前的
    长段正文；``manual``：教师在审核台上「设为共用材料」建的。"""

    LEADING = "leading"
    INSTRUCTION = "instruction"
    BETWEEN = "between"
    MANUAL = "manual"


class TagSource(StrEnum):
    """docs/rebuild/10d §四（决策 28）：``question_tags`` 这一对配对是谁挂上的。

    ``ai`` 由识题后的标签分类调用在置信度 ≥ 0.7 时直接挂上；``manual`` 是教师挂的（含采纳
    「AI 建议」——教师点了采纳，就是教师的决定）。"""

    MANUAL = "manual"
    AI = "ai"


class AnswerSource(StrEnum):
    """docs/rebuild/08b：路径 A 从解析文字里反推出的答案标记为 inferred，
    权重低于路径 B 从图形标注直接读出的答案。"""

    ORIGINAL = "original"
    INFERRED = "inferred"


class VariationReviewStatus(StrEnum):
    """lib/types.ts:17，双 Agent 审校（生成器 → 规则检查 → 独立审校模型）的结论。

    docs/rebuild/11：从 ``jianti_adapters.db.enums`` 移到顶层——``jianti_domains.bank``
    的规则层（候选题存活判定）与变式工作流都要引用它，不再只是一个 ORM 列类型。
    """

    RULES_PASSED = "rules_passed"
    PASSED = "passed"
    REVISED = "revised"


class VariationQualityMode(StrEnum):
    """app/api/questions/[questionId]/variations/route.ts 实测取值。docs/rebuild/11 迁入顶层。"""

    QUICK = "quick"
    REVIEWED = "reviewed"


class VariationRunStatus(StrEnum):
    """docs/rebuild/11 §3：generating/awaiting_teacher/complete/cancelled/failed 在旧系统
    实测存在（app/api/questions/[questionId]/variations/route.ts,
    app/api/variation-runs/[runId]/accept/route.ts）；validating/reviewing 是新系统为双
    Agent 管道拆出的中间态，供进度展示——旧系统的生成过程是进程内同步跑完，不持久化这两态。
    docs/rebuild/11 迁入顶层。
    """

    GENERATING = "generating"
    VALIDATING = "validating"
    REVIEWING = "reviewing"
    AWAITING_TEACHER = "awaiting_teacher"
    COMPLETE = "complete"
    CANCELLED = "cancelled"
    FAILED = "failed"


class VariationCandidateStatus(StrEnum):
    """app/api/variation-runs/[runId]/accept/route.ts 实测取值。docs/rebuild/11 迁入顶层。"""

    AWAITING_TEACHER = "awaiting_teacher"
    ACCEPTED = "accepted"
    REJECTED = "rejected"


class VariationDiagramMode(StrEnum):
    """docs/rebuild/11 §2.1：变式生成请求里题图 DSL 的生成策略。旧系统的
    ``app/api/questions/[questionId]/variations/route.ts`` 已经接受 ``diagramMode``
    （``auto``/``never``，缺省 ``auto``，非法值报错），这里原样移植取值，不是新增维度——
    本阶段新增的是**题图本身**的落地（DSL 解析 + SVG + PNG 栅格化），不是这个参数。
    ``auto`` 由命题模型按题目是否需要配图自行决定；``never`` 强制本批变式一律不出题图。"""

    AUTO = "auto"
    NEVER = "never"


class VariationDifficulty(StrEnum):
    """docs/rebuild/11 §2.1 / 全局约束：变式相对原题的难度调节，默认 ``similar``。"""

    EASIER = "easier"
    SIMILAR = "similar"
    HARDER = "harder"
    MIXED = "mixed"


# ── teaching（docs/plan/13 §4.2：从 jianti_adapters.db.enums 上提——teaching/ 的判分、提交状态机、
# 错题入本都要引用它们，不再只是 ORM 列类型；后两个是本阶段新增）──────────────────────────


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
    """docs/plan/13 R1：规格的 7 态。旧系统只有 assigned/graded，04 阶段加过一个 submitted；
    ``graded`` 删掉（库里没有行；15 阶段导入旧数据时 ``graded → published``）。

    ``submitted`` 只在提交事务内短暂存在——同一事务判完客观题，有要自动给分的题转 ``ai_grading``，
    没有转 ``ai_graded``（界面文案「待复核」）。学生侧折叠成 4 个（``teaching.submission_state``）。
    """

    ASSIGNED = "assigned"
    IN_PROGRESS = "in_progress"
    SUBMITTED = "submitted"
    AI_GRADING = "ai_grading"
    AI_GRADED = "ai_graded"
    REVIEWED = "reviewed"
    PUBLISHED = "published"


class GradedBy(StrEnum):
    """docs/rebuild/04 §2.5 新增字段：谁给的这个分数。``auto`` 客观题判分，``ai`` 自动给分初评
    （采纳后仍是 ``ai``），``teacher`` 教师改过分（docs/plan/13 R2）。"""

    AUTO = "auto"
    AI = "ai"
    TEACHER = "teacher"


class MistakeSource(StrEnum):
    """docs/rebuild/13 §1.4：错题最近一次来自作业还是自主练习。"""

    ASSIGNMENT = "assignment"
    PRACTICE = "practice"


class PracticeMode(StrEnum):
    """docs/rebuild/13 §1.4：自主练习的三种出题方式——按知识点、按错题、按学段学科随机。"""

    BY_TAG = "by_tag"
    BY_MISTAKE = "by_mistake"
    RANDOM = "random"
    #: 13c：学生交卷后对同一份作业的重练（不计入成绩，不进自主练习列表）。
    ASSIGNMENT_RETRY = "assignment_retry"


class RetryReveal(StrEnum):
    """13c D2：重练解锁、答案对学生可见的时刻（老师按作业选）。"""

    AFTER_SUBMIT = "after_submit"
    AFTER_DUE = "after_due"
    AFTER_PUBLISHED = "after_published"


class RetryQuestionMode(StrEnum):
    """13c D4：重练用原题还是换题。"""

    ORIGINAL = "original"
    SWAP = "swap"


class CommentTemplateKind(StrEnum):
    """13 追加需求「评语模板」：教师常用评语分两类——逐题评语与整份提交的总评。"""

    QUESTION = "question"
    SUBMISSION = "submission"
