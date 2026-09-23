"""领域异常基类与错误码枚举。

形状由 docs/rebuild/06 第 1.2 节定死（``code`` / ``status`` / ``retryable``），但 05（认证）
比 06 先执行，而 05 的鉴权依赖立刻就要抛 401/403/404。因此基类与 401/403/404 三个类是 05 落地的，
本文件其余部分——结构性父类、旧系统 14 条错误码对照表全部落实、加上 06 §4（存储）需要的补充
——是 06 加的。**06 只加类，不改基类形状**，唯一的基类新增是 ``retry_after_seconds``，与已有的
``retryable`` 同一个「纯追加」的形状。

两处对 06 第 1.2 节清单的刻意偏离，都记在这里免得下个人以为是漏写：

1. ``UnauthenticatedError``（401）是**新增**的。06 那张表从 403 直接跳到 404，没有 401 的类，
   而 05 的验收门明确要求「无 token 访问受保护端点返回 401」。
2. ``message`` 参数给了默认值。06 的签名是 ``__init__(self, message: str, ...)``，但 05 文档里
   的鉴权代码写的是裸 ``raise NotFoundError()``（跨租户一律 404，不带任何解释性文案正是本意）。
   这里是超集：位置参数照样能传。

前端只认 ``code``，不认 ``message`` 文案。旧系统用中文错误消息做正则匹配决定状态码
（``app/api/questions/[questionId]/variations/route.ts`` 的 ``errorStatus()``），是明确要消灭的技术债。

``title``（RFC7807）的来源定死在这里：**``title = type(exc).default_message``**（每个 code 稳定
不变），**``detail = exc.message``**（实例特定，裸 ``raise NotFoundError()`` 时与 ``title`` 相等，
这是正确行为不是 bug）。camel 化 ``extra``、拼 ``instance``/``requestId`` 是 ``jianti_api.errors``
的职责，不在这里。
"""


class JiantiError(Exception):
    """所有领域异常的基类。

    ``extra`` 放结构化细节（缺哪几页、哪几个题号），会原样进 RFC7807 响应体的 ``extra`` 字段
    （键名在响应层转 camelCase，这里保持 Python 惯用的 snake_case kwargs）。
    """

    code: str = "internal_error"
    status: int = 500
    retryable: bool = False
    #: 429/503 时给客户端的重试建议秒数，写进响应的 Retry-After 头。多数错误不适用，
    #: 默认 None；只有 ExportBusyError 这类"过一会就好"的错误才设置它。
    retry_after_seconds: int | None = None
    default_message: str = "服务器内部错误"

    def __init__(self, message: str | None = None, **extra: object) -> None:
        resolved = message if message else self.default_message
        super().__init__(resolved)
        self.message = resolved
        self.extra = extra


class UnauthenticatedError(JiantiError):
    """没带 token、token 解析失败、验签失败、必需 claim 缺失。

    与 ``ForbiddenError`` 的分界：401 是「你是谁我不知道」，403 是「我知道你是谁但这事你不能干」。
    注意跨租户与越权**都不走 403**，走 404（见 ``NotFoundError`` 的说明）。
    """

    code, status = "unauthenticated", 401
    default_message = "请先登录"


class ForbiddenError(JiantiError):
    """身份有效但状态不允许继续。

    本阶段唯一的用例是「账号尚未加入任何空间」——这不是越权，是账号还没被任何租户接纳，
    告诉用户真实原因才有意义，藏成 404 反而让人无从排查。
    """

    code, status = "forbidden", 403
    default_message = "没有权限执行该操作"


class NotFoundError(JiantiError):
    """不存在，**或者**无权访问。

    docs/rebuild/01 §2.3 第 3 条：跨租户访问一律返回 404 不返回 403，避免泄露资源是否存在。
    旧系统在 ``app/api/files/[...key]/route.ts`` 等处已经是这个做法，新系统把它升级成全系统规则：
    ``require(action)`` 不通过、``require_ops`` 不通过、``X-Tenant-Id`` 不是自己的租户，全部 404。
    """

    code, status = "not_found", 404
    default_message = "资源不存在"


# ── 结构性父类（docs/rebuild/06 §1.2）──────────────────────────────


class ConflictError(JiantiError):
    """资源存在，但当前状态不允许这个操作。下面一串 409 叶子类都继承它。"""

    code, status = "conflict", 409
    default_message = "操作与当前状态冲突"


class ValidationError(JiantiError):
    """请求本身合法（能被路由到、能反序列化），但业务规则不接受这个值。

    与 FastAPI 的 ``RequestValidationError``（Pydantic 模型校验失败）不同层——那个在
    ``jianti_api.errors`` 里单独处理；这里是业务代码主动抛出的语义校验失败。
    """

    code, status = "validation_failed", 422
    default_message = "请求参数不合法"


class PayloadTooLargeError(JiantiError):
    """上传字节数超过某个资源类型的硬性上限（原卷 100MB / 页图 20MB / 提交图片 10MB 等）。

    旧系统三处独立的 413 网关（``app/api/documents/route.ts``、``pages/route.ts``、
    ``imports/questions/route.ts``）统一到这一个类，``code`` 保持旧系统已在用的 ``payload_too_large``。
    """

    code, status = "payload_too_large", 413
    default_message = "上传内容超过大小限制"


class QuotaExceededError(JiantiError):
    """超出配额（次数/额度），不是并发上限——并发上限是 ``ExportBusyError`` 那一类，语义不同。"""

    code, status = "quota_exceeded", 429
    default_message = "超出配额限制"


class ModelError(JiantiError):
    """模型网关调用失败的通用兜底（07 阶段的主要异常来源，06 先把形状定好）。"""

    code, status, retryable = "model_error", 502, True
    default_message = "模型调用失败"


class ModelTimeoutError(ModelError):
    code, status = "model_timeout", 504
    default_message = "模型调用超时"


class ModelRateLimitedError(ModelError):
    code, status = "model_rate_limited", 429
    default_message = "模型调用被限流，请稍后重试"


# ── 旧系统 14 条错误码对照表里的 8 个 409 叶子（docs/rebuild/06 §1.4）────


class ReviewNotReadyError(ConflictError):
    """旧系统 ``lib/document-integrity.ts`` 的 ``reviewReady`` 判定失败。"""

    code = "review_not_ready"
    default_message = "原卷尚未满足入库条件"


class DuplicateQuestionNumberError(ConflictError):
    """旧系统对 ``(document_id, number)`` 唯一索引冲突的嗅探式捕获，这里改成主动校验后抛出。"""

    code = "duplicate_question_number"
    default_message = "题号已存在，请使用唯一题号"


class WorkerRequiredError(ConflictError):
    """识题任务在处理中但没有存活的 worker 持有租约（旧系统已经是这个字面量 code）。"""

    code = "worker_required"
    default_message = "识别任务正在处理中，暂时无法继续"


class LeaseLostError(ConflictError):
    """僵尸 worker 的写入被拒绝——租约已经过期，被另一个 worker 接管（旧系统已经是这个字面量 code）。"""

    code = "lease_lost"
    default_message = "识别租约已失效，请等待重新调度"


class PageContentLockedError(ConflictError):
    """该页已经有识别结果，不能用内容不同的图片覆盖（旧系统 ``PageContentLockedError``）。"""

    code = "page_content_locked"
    default_message = "该页已有识别结果，不能用不同图片覆盖"


class AssignmentClosedError(ConflictError):
    """作业已结束，需要先重新开放才能修改成绩（旧系统 ``AssignmentClosedError``）。"""

    code = "assignment_closed"
    default_message = "作业已结束，请先重新开放后再修改"


class SourceChangedError(ConflictError):
    """变式源题在生成后发生了变化。旧系统这里不一致——生成路径是 422，采用路径是 409；

    新系统统一为 409（执行记录见 docs/rebuild/06 文末「执行记录 / 修正」）。
    """

    code = "source_changed"
    default_message = "原题在生成后发生了变化，请重新生成"


class IdempotencyConflictError(ConflictError):
    """相同幂等键的请求已经在处理中（变式生成、共享包导入两处都用到）。"""

    code = "idempotency_conflict"
    default_message = "相同请求正在处理中，请稍候"


class ExportBusyError(JiantiError):
    """PDF 导出并发已达上限（旧系统 ``PdfExportBusyError``，上限 2）。

    **直接继承 ``JiantiError``，不是 ``QuotaExceededError``**——它是并发上限不是配额，
    ``retry_after_seconds`` 对它才有意义（过几秒并发槽位就会空出来），对配额超限没有意义。
    """

    code, status, retryable, retry_after_seconds = "export_busy", 429, True, 5
    default_message = "导出任务较多，请稍后重试"


# ── 超出旧系统 14 条的补充（每条都有旧系统依据，见 docstring）──────────


class UnsupportedMediaTypeError(JiantiError):
    """内容类型或扩展名不受支持（旧系统 3 处 415：``documents/route.ts``、``pages/route.ts``）。

    文档 §1.4 的表没有 415 这一档，但旧系统确实用了 415 而不是折进 422——折进去会让前端没法
    区分「这题填错了」和「这个文件类型我们不支持」两种完全不同的用户提示。
    """

    code, status = "unsupported_media_type", 415
    default_message = "不支持的文件类型"


class DuplicateNameError(ConflictError):
    """名称唯一性冲突（旧系统 4 处靠嗅探 SQLite 错误消息里的 unique/UNIQUE 字符串）。"""

    code = "duplicate_name"
    default_message = "名称已存在"


class NotImplementedYetError(JiantiError):
    """契约占位端点的统一反馈：response_model 已经定好、进了 OpenAPI，但业务逻辑要等对应阶段落地。

    调用方式 ``raise NotImplementedYetError(stage="11")``——``stage`` 走 ``**extra`` 进
    响应体的 ``extra.stage``，不需要重载 ``__init__``。``grep -rn NotImplementedYetError``
    就是当前后端一份完整的、诚实的 TODO 清单。
    """

    code, status = "not_implemented", 501
    default_message = "该接口尚未实现"


# ── 存储层专用（docs/rebuild/06 §4，jianti_adapters/storage 使用）──────


class InvalidStorageKeyError(ValidationError):
    """对象 key 不满足白名单文法（含路径穿越尝试）。旧系统 ``resolveStorageKey`` 的移植目标。"""

    code = "invalid_storage_key"
    default_message = "存储对象路径不合法"


class UploadNotCompletedError(ConflictError):
    """确认上传时 ``stat()`` 发现对象还不存在——资源行存在，字节还没到，409 不是 404。"""

    code = "upload_not_completed"
    default_message = "上传尚未完成，请稍候重试"


class ResourceNotWritableError(ConflictError):
    """归属资源当前状态不允许写入（原卷已被移除来源 / 提交已不可编辑）。"""

    code = "resource_not_writable"
    default_message = "当前资源状态不允许写入"


class ImageUndecodableError(ValidationError):
    """图片无法解码、已损坏，或触发了解压炸弹防护（旧系统 ``lib/page-image.ts`` 的 sharp 解码失败）。"""

    code = "image_undecodable"
    default_message = "图片无法解码、已损坏或像素数量过大"


class ImageFormatMismatchError(ValidationError):
    """嗅探出的实际格式与客户端声明的 Content-Type 不一致（防止 polyglot 文件伪装成图片）。"""

    code = "image_format_mismatch"
    default_message = "图片内容与声明格式不一致"


class ImageTooLargeError(ValidationError):
    """边长或总像素数超过硬上限（20000px / 4000 万像素），与字节大小的 413 是两回事。"""

    code = "image_too_large"
    default_message = "图片尺寸无效或超过像素上限"


class ImageDimensionMismatchError(ValidationError):
    """解码出的实际宽高与客户端声明的宽高不一致。

    ``question_assets.bbox``/``question_regions.bbox`` 存的是百分比，识题时会乘回页面像素尺寸
    还原成绝对坐标——客户端谎报尺寸会让这一页的每个裁剪都静默错位，且是永久性的。
    这条校验不能删（旧系统 ``lib/page-image.ts`` 的 ``validatePageImage`` 同款断言）。
    """

    code = "image_dimension_mismatch"
    default_message = "图片实际尺寸与声明尺寸不一致"


class ImageAlphaRequiresPngError(ValidationError):
    """带透明通道（alpha/SMask）的图片必须以 PNG 存储——JPEG 没有透明通道，会把透明区压成黑底。"""

    code = "image_alpha_requires_png"
    default_message = "带透明通道的图片必须保存为 PNG"


class NotAPdfError(ValidationError):
    """文件头 5 字节不是 %PDF-。服务端刻意不做更深的 PDF 解析（旧系统的既有选择）。"""

    code = "not_a_pdf"
    default_message = "文件内容不是有效的 PDF"
