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


class AnswerSource(StrEnum):
    """docs/rebuild/08b：路径 A 从解析文字里反推出的答案标记为 inferred，
    权重低于路径 B 从图形标注直接读出的答案。"""

    ORIGINAL = "original"
    INFERRED = "inferred"
