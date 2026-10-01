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


class AccountDisabledError(JiantiError):
    """账号被运营/校管停用（``users.status != active``）。阶段 14 R2：在 ``current_user`` 处强制，
    访问令牌到期前仍有效，但下一个请求即失效。与 ``ForbiddenError`` 分开 code，前端据此展示"账号已停用"。
    """

    code, status = "account_disabled", 403
    default_message = "账号已被停用"


class TenantDisabledError(JiantiError):
    """用户有成员关系，但所属空间全部被停用或软删除。阶段 14 R1/R2。

    与 ``ForbiddenError``（"账号尚未加入任何空间"）分开：这里数据行仍在，只是空间被停用。
    """

    code, status = "tenant_disabled", 403
    default_message = "所在空间已被停用"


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

    def __init__(
        self, message: str | None = None, *, retry_after_seconds: int | None = None, **extra: object
    ) -> None:
        """``retry_after_seconds`` 必须是**实例**属性——基类上它是**类**属性（够

        ``ExportBusyError`` 那种固定 5 秒的场景用），但上游的 ``Retry-After`` 每次都不一样。
        不加这个 ``__init__`` 的话 ``ModelRateLimitedError("...", retry_after_seconds=30)``
        会跟裸 ``code=`` 一样掉进 ``self.extra``，``jianti_api.errors`` 读的
        ``exc.retry_after_seconds`` 仍是 ``None``，429 响应就不带 ``Retry-After`` 头——
        一个完全静默的退化。纯超集改动：现有的 ``raise ModelRateLimitedError()`` 调用点
        行为不变。
        """
        super().__init__(message, **extra)
        if retry_after_seconds is not None:
            self.retry_after_seconds = retry_after_seconds


class ExtractionProtocolError(ModelError):
    """模型流事件违反 meta/question/done 协议（重复 meta、done 后来题、收尾残留……）。

    继承 ModelError 而不是 ValidationError：worker 的重试驱动写成
    ``except ModelError as exc: ... if exc.retryable``，协议违约是典型的
    「换一次调用就好了」，必须落在这一支里。

    ``status=502`` / ``retryable=True`` 从 ``ModelError`` 继承，不重复声明。
    """

    code = "extraction_protocol_error"
    default_message = "模型流事件违反了提取协议"


# ── 模型网关（docs/rebuild/07）────────────────────────────────────────
#
# 全部继承 ModelError 家族而不是散落到 ValidationError/ConflictError，是为了 08 阶段的
# 重试驱动能写成一句 `except ModelError as exc: ... if exc.retryable`。少数例外
# （ThinkingModeIncompatibleError）在各自 docstring 里说明理由。
#
# 杀掉旧系统的动态 code `provider_http_{status}`，映射到下面这几个固定 code——
# "前端只认 code" 的规则让动态 code 反而有害：前端要写 ~20 个 provider_http_* 分支，
# 类似 __subclasses__() 的错误码枚举测试根本看不到它们。上游状态码放 extra.providerStatus；
# 上游响应体只进服务端日志不进响应（它可能回显请求片段）。


class StreamIdleTimeoutError(ModelTimeoutError):
    """流式调用连续 90 秒没有产出任何 delta（含 thinking）。

    与 ``ModelTimeoutError`` 的分界是 07 §2.1 全文最重要的一条：这是**空闲**超时不是**总**
    超时。一个跑了 10 分钟但持续吐 token 的请求不该落到这里；落到这里意味着对端真的卡住了，
    退避重试是对的，所以继承 504 + retryable（从 ``ModelTimeoutError`` 继承）。
    """

    code = "stream_idle_timeout"
    default_message = "模型连续 90 秒没有输出，已中止本次流式调用"


class StreamAbortedError(ModelError):
    """流被对端提前断开（旧实现靠 ``idleTimedOut`` 标志位与上一条区分）。

    必须和 ``stream_idle_timeout`` 分成两个 code：同样是"流断了"，一个说明模型卡死
    （该换模型或降并发），一个说明网络/网关抖动（重试大概率就好了），运营排查时靠这一位区分。
    """

    code = "stream_aborted"
    default_message = "模型流被中途中断"


class ThinkingModeIncompatibleError(ModelError):
    """该模型无法关闭推理，与本项目固定 ``reasoning_effort: "none"`` 不兼容（07 §2.4 第二级）。

    **``retryable = False``，且 ``status`` 覆盖成 422。** 这是本家族里唯一不是 502 的一个：
    上游没有坏，是这条 profile 选错了模型，重试一万次也一样，用户要做的是去改配置——
    这正是 422「请求本身合法但业务规则不接受这个值」的语义，这里"值"是被选中的模型。
    仍然继承 ``ModelError`` 而不是 ``ValidationError``：08 阶段的重试驱动写的是
    ``except ModelError``，改挂到 ``ValidationError`` 名下会让它直接穿透 worker 的重试逻辑，
    变成一个没人处理的异常。
    """

    code, status, retryable = "thinking_mode_incompatible", 422, False
    default_message = "该模型无法关闭推理模式，与本项目不兼容"


class ModelNetworkError(ModelError):
    """连不上模型网关：DNS 失败、TCP 连接失败、TLS 握手失败、连接池耗尽。

    对应旧实现 ``error instanceof TypeError``（fetch 的连接异常，含 ``error.cause``），
    新实现是 ``httpx.TransportError`` 那一支。旧 code 是裸的 ``network_error``——这里改叫
    ``model_network_error``：新系统里"网络错误"不止一处（Casdoor JWKS 拉取也会有），
    一个不带命名空间的 code 迟早撞车。旧 code 不在 06 §1.4 的 14 条对照表里，改名不破契约。
    """

    code = "model_network_error"
    default_message = "无法连接模型服务"


class ModelAuthError(ModelError):
    """上游返回 401/403：API Key 无效、过期、或没有该模型的权限。

    ``retryable = False``——重试只会把一个已经失效的 key 再打十次。前端见到这个 code
    要给的是"去模型配置更新 API Key"的入口，不是"请稍后重试"。
    """

    code, retryable = "model_auth_failed", False
    default_message = "模型 API Key 无效或无权访问该模型"


class ModelRequestRejectedError(ModelError):
    """上游返回 400/404/422，且已经走完 07 §2.4 第一级的兼容重发仍然失败。

    ``retryable = False``。多半是 base URL 拼错、模型名不存在、或这个网关不认某个字段——
    全部要人去改配置。``extra.providerStatus`` 带上游真实状态码供运营排查；
    **上游响应体只进服务端日志不进响应**（它可能回显请求片段）。
    """

    code, retryable = "model_request_rejected", False
    default_message = "模型服务拒绝了本次请求"


class ProviderStreamError(ModelError):
    """SSE 帧自身携带了错误对象（三家各有各的形状，见 ``jianti_domains.billing.stream_events``）。

    旧系统的字面量 code，保留。``extract_delta()`` 直接抛这个而不是往 ``ModelDelta``
    上挂一个 ``error`` 字段——理由见 ``jianti_domains.ports.ModelDelta`` 的 docstring。
    """

    code = "provider_stream_error"
    default_message = "模型流返回错误"


class EmptyModelResponseError(ModelError):
    """整个调用结束但没解析出任何可用文本（旧实现两处 ``empty_stream`` 合并成一个）。

    可重试：实测多数情况是网关抽风回了一个空 choices，重来一次就好。
    """

    code = "model_empty_response"
    default_message = "模型没有返回可解析内容"


class ModelRedirectBlockedError(ModelError):
    """调用过程中被重定向到了私有网段，已中止（07 §3.3 第三条）。

    **不放在下面的 422 三兄弟里**：那三个是保存配置时对用户输入的校验；这一条发生在调用途中，
    此刻没有任何"请求参数"可以指摘，是一次被拦下的 SSRF 尝试。``retryable = False``——
    重试只会把同一个重定向再走一遍。
    """

    code, retryable = "model_redirect_blocked", False
    default_message = "模型服务重定向到内网地址，已拒绝"


# 模型配置的前置条件（409）：资源状态不允许继续，不是请求参数错。与 upload_not_completed /
# review_not_ready 同一类，三个分开是因为前端要给三个不同的引导动作。


class ModelNotConfiguredError(ConflictError):
    """租户既没有指定 profile、也没有默认设置、平台池里也没有可用的（旧实现的第一句报错）。"""

    code = "model_not_configured"
    default_message = "尚未配置可用的模型，请先在模型配置中添加"


class ModelProfileDisabledError(ConflictError):
    """选中的 profile 存在但 ``enabled = false``。

    "不存在"与"跨租户"走 ``NotFoundError``（全系统规则），只有"确实是你的、只是被停用了"
    才走这里——否则就把"这条配置是否存在"泄露给了别的租户。
    """

    code = "model_profile_disabled"
    default_message = "所选模型配置已停用"


class ModelKeyMissingError(ConflictError):
    """profile 存在且启用，但 ``api_key_ciphertext``/``api_key_iv`` 为空。"""

    code = "model_key_missing"
    default_message = "该模型配置缺少 API Key"


# Base URL 的 SSRF 防护（422）：保存配置时对用户输入的校验，三条分开给三种不同的提示文案。


class InvalidModelBaseUrlError(ValidationError):
    code = "model_base_url_invalid"
    default_message = "API Base URL 格式不正确"


class InsecureModelBaseUrlError(ValidationError):
    """必须 HTTPS，例外只有 ``localhost``/``127.0.0.1``/``::1``（旧实现 ``validateModelBaseUrl``）。"""

    code = "model_base_url_insecure"
    default_message = "API Base URL 必须使用 HTTPS，仅本机地址允许 HTTP"


class PrivateNetworkBaseUrlError(ValidationError):
    """域名解析到 10/8、172.16/12、192.168/16、169.254/16、fd00::/8 等私有网段。

    07 §3.3 只对 ``tenant``/``personal`` scope 生效；``platform`` scope 由运营负责，
    这个分支判断在 ``jianti_adapters.models.ssrf`` 里做，不在异常类里。
    """

    code = "model_base_url_private_network"
    default_message = "API Base URL 指向内网地址，已拒绝"


# ── 旧系统 14 条错误码对照表里的 8 个 409 叶子（docs/rebuild/06 §1.4）────


class ReviewNotReadyError(ConflictError):
    """旧系统 ``lib/document-integrity.ts`` 的 ``reviewReady`` 判定失败。"""

    code = "review_not_ready"
    default_message = "原卷尚未满足入库条件"


class DocumentHasReferencedQuestionsError(ConflictError):
    """原卷的题目已被组卷或作业引用，不能连题目一起硬删。

    ``paper_items`` / ``assignment_items`` / ``submission_scores`` 对 ``questions`` 是
    ``RESTRICT`` 外键（``docs/rebuild/04`` §4.4：已被组卷或布置引用的题目不能删），
    ``documents → questions`` 那一条级联删到这些表时会被数据库拒掉。旧系统把那个
    ``IntegrityError`` 直接漏成一个 500；这里把它翻译成一个**类型化的 409**，让前端能给出
    "这份卷子里的题目已被引用，请先删除引用（或改用 source_only 只移除原卷来源）"这种可操作
    提示，而不是一句"服务器内部错误"。
    """

    code = "document_has_referenced_questions"
    default_message = "原卷中有题目已被试卷或作业引用，无法连题目一起删除"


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


class LooseImageStatusConflictError(ConflictError):
    """docs/rebuild/10e §三：待绑定图片当前的状态不允许这个操作——绑定 / 忽略要求它还是 ``pending``，
    解除要求它已经 ``bound`` 或 ``ignored``。多半是另一个标签页刚处理过它；``extra.status`` 带当前状态。"""

    code = "loose_image_status_conflict"
    default_message = "这张图片的处理状态已经变了，请刷新后重试"


class DuplicateDocumentNameError(ConflictError):
    """docs/rebuild/10f §二（决策 40）：同租户里已有同名（``name_key`` 相同）、状态不是 ``failed`` 的文档。

    注册时抛出，**不建行**——原卷与页图都还没传。``extra`` 带最近一份同名文档的 ``existing_document_id`` /
    ``existing_name`` / ``existing_status`` / ``existing_created_at`` 与 ``same_name_count``；客户端带
    ``allowDuplicateName: true`` 重发即放行（教师点了「仍然上传」）。
    """

    code = "duplicate_document_name"
    default_message = "该文档已上传"


class DuplicateDocumentContentError(ConflictError):
    """docs/rebuild/10f §三（决策 41）：第一次入队时，逐页文字指纹与同租户一份已入队的文档 ≥ 90% 一致。

    文档保持 ``uploading``、不建任务、不调模型。``extra`` 带那份文档的 ``existing_*`` 四项与
    ``matched_pages`` / ``compared_pages``；客户端带 ``allowDuplicateContent: true`` 重新入队即放行
    （「仍然识别」）。
    """

    code = "duplicate_document_content"
    default_message = "内容与已有文档相同"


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


class DuplicateNameError(ConflictError):
    """名称唯一性冲突（旧系统 4 处靠嗅探 SQLite 错误消息里的 unique/UNIQUE 字符串）。"""

    code = "duplicate_name"
    default_message = "名称已存在"


class WorkerInternalError(JiantiError):
    """worker 在识题过程中撞上一个**没有**被包装成 ``JiantiError`` 的异常。

    08 阶段终审复核 Important 2：``jianti_worker.tasks.extraction._run_claimed`` 此前只
    捕获 ``LeaseLostError``/``JiantiError``，任何别的异常（``PillowCropper.crop`` 没有把
    ``PIL.UnidentifiedImageError`` 之类的 ``OSError`` 包成 ``JiantiError``；流跑到一半撞上
    一个裸 ``asyncpg.OperationalError`` 同理）会整个逃出任务，于是这次失败**完全没有被
    记账**：不走 ``_report_failure``（熔断计数不涨、``document_jobs`` 也不落真实错因），
    任务卡在 ``processing`` 直到 90 秒租约自然过期，最后由回收器写下一句
    ``"工作进程中断，等待自动恢复"``——告诉运营"进程被打断了"，而真相是它撞上了一个
    真实的 bug。这个类的存在就是为了让那条路径有一个诚实的落点。

    ``retryable = True``：一次未预期的异常最可能的成因是瞬时的（某一页图片恰好损坏会在
    重试里稳定复现并最终走到 ``failed``，而连接抖动重试一次就好），退避重试的代价远小于
    把一次可自愈的故障钉死成终态。真实的 Python traceback 由抛出点用
    ``logger.exception`` 记进服务端日志——``message`` 只带异常类型与文案，不把整段
    traceback 写进教师可见的 ``document_jobs.last_error``。
    """

    code, retryable = "worker_internal_error", True
    default_message = "识题任务因内部错误中止"


class NotImplementedYetError(JiantiError):
    """契约占位端点的统一反馈：response_model 已经定好、进了 OpenAPI，但业务逻辑要等对应阶段落地。

    调用方式 ``raise NotImplementedYetError(stage="11")``——``stage`` 走 ``**extra`` 进
    响应体的 ``extra.stage``，不需要重载 ``__init__``。``grep -rn NotImplementedYetError``
    就是当前后端一份完整的、诚实的 TODO 清单。
    """

    code, status = "not_implemented", 501
    default_message = "该接口尚未实现"


class PaperAssignedError(ConflictError):
    """试卷已被作业引用（``assignments.paper_id`` RESTRICT，docs/rebuild/04）。旧系统没有
    作业外键，这里显式拒绝（docs/plan/12 R10）。
    """

    code = "paper_assigned"
    default_message = "这份试卷已布置为作业，不能删除"


class PaperQuestionUnavailableError(ValidationError):
    """要加入试卷的题不在题库里（未入库 / 待复核 / 不是卡片），``extra.questionIds`` 列出
    这些 id（docs/plan/12 R8）。
    """

    code = "paper_question_unavailable"
    default_message = "有题目已不在题库中，不能加入试卷"


# ── 题库与变式（docs/rebuild/11，R7）──────────────────────────────────
#
# 六个新错误码：旧系统对「题目被引用」「文件夹非空」两条是**静默**处理（悄悄把题从试卷里
# 删掉、悄悄跳过校验），对变式的状态冲突/规则拒绝是靠错误消息文案做正则判状态码
# （``app/api/variation-runs/[runId]/accept/route.ts`` 的 catch 块：
# ``/不存在/.test(message) ? 404 : /已|变化|处理|当前/.test(message) ? 409 : 422``）——
# 本阶段把这些行为全部升级成类型化异常。


class QuestionReferencedError(ConflictError):
    """题目已被组卷/作业/批改引用（``paper_items``/``assignment_items``/``submission_scores``/
    ``mistake_book`` 对 ``questions`` 是 RESTRICT）。旧系统批量删除题目时静默把题从试卷里删掉
    （``lib/question-bulk-actions.ts``），这里改为拒绝整批（docs/rebuild/11 R8）。
    """

    code = "question_referenced"
    default_message = "有题目已被组卷或作业引用，不能删除"


class FolderNotEmptyError(ConflictError):
    """文件夹内还有题目或子文件夹，不能删除（旧系统 ``app/api/question-folders/[folderId]/
    route.ts`` 的 ``DELETE`` 处理器同一条校验，409，文案原样保留）。"""

    code = "folder_not_empty"
    default_message = "请先移走文件夹中的题目和子文件夹，再删除此文件夹"


class FolderDepthExceededError(ValidationError):
    """文件夹层级超过 ``MAX_QUESTION_FOLDER_DEPTH``（旧系统 ``lib/question-folder-rules.ts``
    实测为 8）。旧系统这条校验走裸 ``Error``，落进路由的通用 catch 变成 400；这里升级成 422
    （请求本身合法，是这次移动/创建的目标层级不被业务规则接受）。"""

    code = "folder_depth_exceeded"
    default_message = "题库文件夹最多支持 8 层"


class VariationSourceIneligibleError(ConflictError):
    """原题当前不满足生成变式的前置条件——未入库、待复核、本身就是变式题、缺答案、题图数量或
    格式不满足要求。``extra.reason`` 见 docs/rebuild/11 §4.3 的枚举（``not_approved`` /
    ``needs_review`` / ``is_variation`` / ``answer_missing`` / ``too_many_images`` /
    ``image_missing`` / ``image_unsupported`` / ``image_too_large``）。
    """

    code = "variation_source_ineligible"
    default_message = "这道题暂不适合生成变式"


class VariationRejectedError(ValidationError):
    """规则层存活候选不足，或审校模型判定不合格（审校分数线 75，见 ``docs/rebuild/04`` 领域
    不变量表）。旧系统靠错误消息文案里的「候选/审校」关键词做正则匹配来决定这条落 502 还是
    422（``app/api/questions/[questionId]/variations/route.ts::errorStatus``）——这里改成
    类型化的 422，不再依赖文案。``extra.rule`` 是触发拒绝的规则码，``extra.rejected`` 是被
    淘汰的候选及其原因（前两条，§4.3 冻结的 HTTP 响应形状，不能变）。

    ``rejected_candidate_count``/``all_rejected_reasons`` 是**实例属性**，不进 ``self.extra``
    （``jianti_api/errors.py`` 只读 ``exc.extra`` 拼 RFC7807 的 ``extra`` 字段，这两个属性因此
    不会泄漏进 HTTP 响应）——运行失败收尾（``variation_service.py`` 的 ``_RunWriter.fail``）
    要把规则层完整的淘汰计数/原因写进 ``variation_runs.result_json``，供
    ``GET /variation-runs/...`` 报出真实的 ``workflow.rejectedCandidateCount``/
    ``rejectedReasons``，而不是把 HTTP 错误响应里那截断到两条的 ``extra.rejected`` 当成全量
    （final-fix Task 5，A-Minor-2）。
    """

    code = "variation_rejected"
    default_message = "本批变式未通过质量检查，请重试"

    def __init__(
        self,
        message: str | None = None,
        *,
        rejected_candidate_count: int = 0,
        all_rejected_reasons: tuple[str, ...] = (),
        **extra: object,
    ) -> None:
        super().__init__(message, **extra)
        self.rejected_candidate_count = rejected_candidate_count
        self.all_rejected_reasons = all_rejected_reasons


class VariationRunStateConflictError(ConflictError):
    """这批候选题当前的状态不允许本次操作（已入库 / 已放弃 / 不在等待教师处理 / 候选题已被
    处理）。旧系统在 ``app/api/variation-runs/[runId]/accept/route.ts`` 里对「这批候选题已经
    入库」「这批候选题当前不可采用」「候选题不存在、已处理或不属于本批次」「本批候选题已被
    其他操作处理，请刷新题库」等一串状态冲突消息，靠正则 ``/已|变化|处理|当前/`` 统一判 409；
    这里把它们收敛成一个类型化的 code，``extra.status`` 带当前运行状态。
    """

    code = "variation_run_state_conflict"
    default_message = "这批候选题当前不可操作"


# ── 学生端·作业闭环（docs/plan/13 §4.3）─────────────────────────────
#
# 八个新错误码。``assignment_closed`` 06 就登记了，本阶段才第一次有人抛；截止与关闭分成两个 code
# （R13）——前端对「已截止」只提示，对「已关闭」还要告诉教师「先重新开放」。


class AssignmentPastDueError(ConflictError):
    """已过截止时间（``now > due_at``）：学生不能再保存草稿、上传照片或提交（R13）。"""

    code = "assignment_past_due"
    default_message = "作业已过截止时间"


class AssignmentMissingAnswersError(ConflictError):
    """试卷里有题缺标准答案，布置前要教师确认（``acknowledgeMissingAnswers``）；缺答案的题不能
    自动判分，只能等教师手工打分。``extra.missing_answer_count`` 给确认框显示数量。
    """

    code = "assignment_missing_answers"
    default_message = "试卷中有题目缺少标准答案"


class AnswerImageLimitError(ValidationError):
    """每题最多 3 张作答照片（``teaching.scoring.MAX_IMAGES_PER_ANSWER``，D6）。"""

    code = "answer_image_limit"
    default_message = "每道题最多上传 3 张照片"


class StudentNotLinkedError(NotFoundError):
    """当前学生账号没有关联任何学生档案（``students.user_id``，R17）。继承 404：单个资源找不到
    与越权同一档，前端按 code 提示「请联系老师关联账号」。
    """

    code = "student_not_linked"
    default_message = "当前账号还没有关联学生档案"


class RetryUnavailableError(ConflictError):
    """交后重练现在不可用（13c）。``extra.reason``：``disabled``（老师没开）/ ``not_submitted``（还没交卷）/
    ``not_revealed``（答案还没公布，``extra.reveal_at`` 可能给出预计时刻）。
    """

    code = "retry_unavailable"
    default_message = "现在还不能重练这份作业"


class AssignmentCodeInvalidError(NotFoundError):
    """作业码不存在、已被教师关闭、作业已结束，或不属于本校——一律同一个 404，不告诉学生具体是哪一种
    （码只有 8 位随机字符，不能给猜码的人多余的线索）。
    """

    code = "assignment_code_invalid"
    default_message = "作业码无效或已关闭"


class StudentAccountLinkedError(ConflictError):
    """这个学生账号已经关联了另一条学生档案（部分唯一索引 ``uq_students_tenant_id_user_id``，R17）。"""

    code = "student_account_linked"
    default_message = "该学生账号已关联其他学生"


class PracticeNoQuestionsError(ValidationError):
    """按所选条件在校本题库里找不到可练习的题（R14：只出有标准答案的选择 / 填空题）。"""

    code = "practice_no_questions"
    default_message = "没有符合条件的练习题"


class GradingOutputInvalidError(ModelError):
    """自动给分的模型输出没有通过校验（R9：不是 JSON 对象、分数越界、要点缺失……）。与
    ``ExtractionProtocolError`` 同一个定位：模型这次没守输出协议，重试多半能好——``status=502`` /
    ``retryable=True`` 从 ``ModelError`` 继承，按运行级退避重试。
    """

    code = "grading_output_invalid"
    default_message = "自动给分结果无效"


class AssignmentCodeExhaustedError(JiantiError):
    """作业码连撞 10 次唯一约束。8 位 32 进制约 1.1×10¹² 种，实际不可达——存在只是为了不冒
    裸 500；``retryable = True``：重试一次几乎必然成功。
    """

    code, status, retryable = "assignment_code_exhausted", 503, True
    default_message = "暂时无法生成作业码，请重试"


# ── 存储层专用（docs/rebuild/06 §4，jianti_adapters/storage 使用）──────


class InvalidStorageKeyError(ValidationError):
    """对象 key 不满足白名单文法（含路径穿越尝试）。旧系统 ``resolveStorageKey`` 的移植目标。"""

    code = "invalid_storage_key"
    default_message = "存储对象路径不合法"


class UploadNotCompletedError(ConflictError):
    """确认上传时 ``stat()`` 发现对象还不存在——资源行存在，字节还没到，409 不是 404。"""

    code = "upload_not_completed"
    default_message = "上传尚未完成，请稍候重试"


class StorageObjectMissingError(ConflictError):
    """已经入库的资源行指向的存储对象读不到——``stat()`` 返回 ``None``。

    与 ``UploadNotCompletedError`` 的分界：那一条发生在**确认上传**的那一刻（字节还在
    路上是完全正常的中间状态，教师重试一次就好）；这一条发生在**很久以后**真正要用这个
    对象的时候（识题要读页图、导出要读裁剪图），此刻 ``pages``/``question_assets`` 的行
    早已经是 completed 状态，对象却不在——要么是一次存储侧的瞬时读失败，要么是行与对象
    之间真的不一致了。两种原因运营的处置完全不同，混成同一个 code 就没法区分。

    ``retryable = True``（覆盖 ``ConflictError`` 继承来的 ``False``）：瞬时读失败是这两种
    原因里更常见、也更容易自愈的那一种，而真正的不一致会在重试耗尽后照样落到
    ``failed``，只是多花几次退避——反过来把一次网络抖动钉死成不可重试的终态则救不回来。

    08 阶段终审复核 T8 Finding 4：``assemble_extraction_request`` 此前把
    ``stat() is None`` 和 ``stat().size > 上限`` 合并成同一条 ``PayloadTooLargeError``，
    对一份存储对象缺失的原卷给出"图片超过大小上限"这个事实上错误的诊断，且顺带把它标成
    不可重试。
    """

    code, retryable = "storage_object_missing", True
    default_message = "存储对象缺失，无法读取"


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


# ── 阶段 14 A4：Casdoor 管理端口与邀请 ───────────────────────────────


class CasdoorAdminUnavailableError(JiantiError):
    """未配置 Casdoor 管理凭据（``CASDOOR_MGMT_CLIENT_ID/SECRET``）。

    不静默降级：需要在 Casdoor 里建号的操作（邀请、带账号名册导入）在没有管理凭据时
    直接 503，也不会写任何本地数据（docs/plan/14 R3）。
    """

    code, status = "casdoor_admin_unavailable", 503
    default_message = "账号服务未配置管理凭据，暂时无法创建账号"


class CasdoorAdminError(JiantiError):
    """调用 Casdoor 管理 API 失败（网络、超时、非 2xx、``status=error``）。上游响应体不进 ``extra``。"""

    code, status = "casdoor_admin_failed", 502
    default_message = "账号服务调用失败"


class InvitationNotFoundError(NotFoundError):
    """邀请不存在，或不属于当前租户（跨租户与不存在同一响应）。"""

    code = "invitation_not_found"
    default_message = "邀请不存在"


class InvitationExpiredError(ConflictError):
    code = "invitation_expired"
    default_message = "邀请已过期"


class InvitationExistsError(ConflictError):
    """同一租户同一邮箱已有一条未过期的待接受邀请。"""

    code = "invitation_exists"
    default_message = "该邮箱已有待接受的邀请"


class InvitationNotPendingError(ConflictError):
    """邀请已被接受/撤销/过期，不能再次流转。"""

    code = "invitation_not_pending"
    default_message = "邀请已不在待接受状态"


# ── 阶段 14 B2：运营用户管理 ─────────────────────────────────────────


class CannotDisableSelfError(ConflictError):
    """运营不能停用自己的账号（会把自己锁在门外）。"""

    code = "cannot_disable_self"
    default_message = "不能停用自己的账号"


# ── 阶段 14 B1：租户生命周期 ──────────────────────────────────────────
class TenantNameMismatchError(ValidationError):
    """软删除的二次确认名称与租户名称不一致。"""

    code = "tenant_name_mismatch"
    default_message = "确认名称与租户名称不一致"


class TenantDeletedError(ConflictError):
    """租户已被软删除：停用/启用/再次删除都无意义，要先恢复。"""

    code = "tenant_deleted"
    default_message = "租户已被删除，请先恢复"


class TenantNotDeletedError(ConflictError):
    """恢复一个并未被删除的租户。"""

    code = "tenant_not_deleted"
    default_message = "租户并未被删除"


class TenantRestoreWindowPassedError(ConflictError):
    """软删除超过 90 天，恢复窗口已过（数据随时会被 ``purge-tenants`` 清理）。"""

    code = "tenant_restore_window_passed"
    default_message = "已超过 90 天恢复期，无法恢复"


# ── 阶段 14 C1：学校成员与班级任教 ─────────────────────────────────────


class LastSchoolAdminError(ConflictError):
    """停用会让本校不剩任何可用的学校管理员。"""

    code = "last_school_admin"
    default_message = "本校至少要保留一名可用的学校管理员"


class ClassTeachersInvalidError(ValidationError):
    """班级任教名单不合法：成员不是本校可用教师、重复、或没有任课教师。"""

    code = "class_teachers_invalid"
    default_message = "任教名单不合法"


# ── 阶段 14 C2：名册导入 ──────────────────────────────────────────────
class RosterInvalidError(ValidationError):
    """名册 CSV 有错（格式 / 逐行校验，或与花名册冲突 ``reason=rename_not_allowed``）。
    真实导入遇到任何一条错误都不写任何数据；``extra.errors`` 是**全部**行错误
    （``line`` / ``field`` / ``code`` / ``message`` / 可选 ``reason``），前端按行渲染。
    """

    code, status = "roster_invalid", 422
    default_message = "名册文件有错误，请修改后重新导入"


# ── 阶段 14 C3：校本库 ────────────────────────────────────────────────
class QuestionNotInBankError(ValidationError):
    """共享到校本库的题必须是已入库（已通过、所属文档已完成审核）的题，``extra.questionIds`` 列出不合格的。"""

    code = "question_not_in_bank"
    default_message = "只有已入库的题目才能共享到校本库"


# ── 阶段 14 D2：标签目录 ───────────────────────────────────────────────
class TagInUseError(ConflictError):
    """标签已被题目引用：不能改名、不能删除（只能停用）。"""

    code = "tag_in_use"
    default_message = "该标签已被题目使用，只能停用，不能改名或删除"


class TagNameTakenError(ConflictError):
    """同一学科学段下标签名重复（含与平台标签重名）。"""

    code = "tag_name_taken"
    default_message = "该学科学段下已有同名标签"


class TagParentInvalidError(ValidationError):
    """上级标签不合法：形成环，或与本标签不在同一学科学段。"""

    code = "tag_parent_invalid"
    default_message = "上级标签不合法"


# ── 阶段 14 D1：平台公共题库 ──────────────────────────────────────────
class AdoptAssetMissingError(ConflictError):
    """采纳时源题的某张题图 / 材料图在对象存储里找不到，整道题不采纳（已复制的对象清掉）。
    ``extra.key`` 是缺失的源对象 key。"""

    code = "adopt_asset_missing"
    default_message = "源题的图片文件缺失，无法采纳"


# ── 阶段 14 D3：预设版本化 ────────────────────────────────────────────
class PresetVersionNotDraftError(ConflictError):
    """只有草稿版本可以编辑或发布。"""

    code = "preset_version_not_draft"
    default_message = "只有草稿版本可以编辑或发布"


class PresetVersionNotPublishedError(ConflictError):
    """只有已发布版本可以停用。"""

    code = "preset_version_not_published"
    default_message = "只有已发布的版本可以停用"


class PresetLastPublishedError(ConflictError):
    """停用会让这套预设不剩任何已发布版本（新建试卷将无版本可用）。"""

    code = "preset_last_published"
    default_message = "该预设至少要保留一个已发布版本"


# ── 阶段 14 R1：重置密码 ──────────────────────────────────────────────
class CannotResetSelfError(ConflictError):
    """不能重置自己的密码（在账号服务里自行修改）。"""

    code = "cannot_reset_self"
    default_message = "不能重置自己的密码，请在账号中心自行修改"


class UserNotResettableError(ValidationError):
    """在账号服务里找不到这个本地用户对应的账号，无法重置密码。"""

    code = "user_not_resettable"
    default_message = "找不到该用户在账号服务中的账号，无法重置密码"


class StudentHasNoAccountError(ValidationError):
    """这名学生还没有关联登录账号（``students.user_id`` 为空），没有密码可重置。"""

    code = "student_has_no_account"
    default_message = "该学生还没有关联登录账号"


class UsernameTakenError(ConflictError):
    """账号服务里已有同名的登录用户名（业务池里用户名全局唯一）。"""

    code = "username_taken"
    default_message = "这个用户名已被占用，请换一个"


class EmailTakenError(ConflictError):
    """邮箱已被同一个池里的另一个账号使用。"""

    code = "email_taken"
    default_message = "这个邮箱已被其他账号使用，请换一个"


class StudentAlreadyHasAccountError(ConflictError):
    """学生已经关联了登录账号，不能再为他创建一个。"""

    code = "student_already_has_account"
    default_message = "该学生已经有登录账号，不能重复创建"


class InvalidCurrentPasswordError(ValidationError):
    """修改自己的密码时，账号服务拒绝了「当前密码」（最常见是填错；账号服务的拒绝原因不透出）。"""

    code = "current_password_invalid"
    default_message = "当前密码不正确"


class PasswordUnchangedError(ValidationError):
    """新密码与当前密码相同，没有修改的意义。"""

    code = "password_unchanged"
    default_message = "新密码不能与当前密码相同"
