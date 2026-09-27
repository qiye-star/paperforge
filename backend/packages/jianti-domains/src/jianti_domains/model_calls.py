"""一次模型调用的**形状**：协议名、图片、用量、单价、已解析的连接配置、调用请求。

**纯逻辑零 IO**，放在 ``jianti_domains`` 顶层而不是 ``jianti_domains.billing`` 里——理由不是
风格而是硬约束，与 ``storage_keys.py`` 完全同理：``ports.py`` 的 ``ModelPort`` 签名要用到这里
的每一个类型，而 08 阶段的 ``jianti_domains.ingestion.service`` 会 import ``ports``。
``import-linter`` 的 ``independence`` 契约认**间接**链路——若这些类型住在
``jianti_domains.billing`` 里，``ingestion → ports → billing`` 就是一条 ``domain-isolation``
违规，而且会在 08 的第一行代码时才炸，看起来像 08 的错，实际是 07 埋的。把它们放在顶层兄弟
模块，六个领域和 ``ports`` 都能合法 import，彼此之间仍然没有任何边。

## 三个 StrEnum 为什么从 ``jianti_adapters.db.enums`` 搬到这里

``db/enums.py`` 现在从本模块 **re-export** ``ModelProtocol``/``ModelProfileScope``/
``UsagePurpose``，不是各存一份。这与 ``jianti_core.types.Role`` ↔
``jianti_adapters.db.enums.MembershipRole`` 那对"重复定义 + 同步测试"的先例不同，是刻意的：
那一对的**成员集合本来就不一样**（``Role`` 多一个 ``platform_admin``），必须是两个类型；
而这三个枚举的字符串必须**逐字相同**——同一批字面量既是 ``enum_col()`` 渲染出的 CHECK
约束取值，又是协议分发/请求构造代码里的 ``match`` 分支。让它们成为两个对象，唯一的产出
就是一个需要靠测试去挡的漂移面。``enum_col()`` 只读 ``.value``，搬家不改变任何已生成的
约束定义，因此不需要迁移。
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from enum import StrEnum
from typing import Final
from uuid import UUID

from pydantic import SecretStr

# ── 协议、scope、用途 ──────────────────────────────────────────


class ModelProtocol(StrEnum):
    """lib/model-protocols.ts 逐字移植。旧系统的 ``openai-compatible`` 别名不带入新系统——

    ``normalize_model_protocol`` 在旧实现里做了这个归一化，新实现直接要求调用方传规范值。
    """

    OPENAI_CHAT_COMPLETIONS = "openai-chat-completions"
    OPENAI_RESPONSES = "openai-responses"
    ANTHROPIC_MESSAGES = "anthropic-messages"


class ModelProfileScope(StrEnum):
    """决策 9「平台供给 + 允许自带 Key」。只有 ``PLATFORM`` 的调用占租户配额（07 §5.1）。"""

    PLATFORM = "platform"
    TENANT = "tenant"
    PERSONAL = "personal"


class UsagePurpose(StrEnum):
    """一次调用写进 ``usage_records.purpose`` 的用途。取值来自旧系统实测字面量，

    不是 docs/rebuild/07 §4.3 的速记名——完整取舍见该文档的执行记录。
    """

    PAGE_EXTRACTION = "page_extraction"
    VARIATION_GENERATION = "variation_generation"
    VARIATION_REVIEW = "variation_review"
    SUBMISSION_GRADING = "submission_grading"
    CONNECTION_TEST = "connection_test"
    #: docs/rebuild/10d §四（决策 27）：识题之后的学科判定 + 标签分类，纯文本调用。
    TAGGING = "tagging"


# ── 常量 ────────────────────────────────────────────────────────
#
# 全部是 Final 常量，不是 Settings 字段——理由同 storage_keys.LIMITS：验收清单里逐字写死
# 的数字，一次 .env 编辑不该能静默作废一条验收标准。

#: 旧实现 ``VISION_STREAM_IDLE_TIMEOUT_MS = 90_000``。**空闲超时不是总超时**——收到任意
#: delta（含 thinking）就重置。测试注入用的是 ``HttpModelGateway(idle_timeout_seconds=...)``
#: 构造参数，不是这个常量本身——参见 ``jianti_adapters.models.sse`` 的测试。
STREAM_IDLE_TIMEOUT_SECONDS: Final[float] = 90.0

#: 三协议一律默认 0（07 §一）。11 阶段的命题 Agent 会按调用覆盖成 0.35。
DEFAULT_TEMPERATURE: Final[float] = 0.0

#: Anthropic Messages 的 ``max_tokens`` 是**必填**字段，没传就是 400；另两个协议不传即不限。
#: 旧实现 ``input.maxOutputTokens ?? 32768``。
ANTHROPIC_DEFAULT_MAX_TOKENS: Final[int] = 32_768


# ── 值对象 ────────────────────────────────────────────────────
#
# 全部 @dataclass(frozen=True, slots=True)，不是 pydantic BaseModel——与 ports.py 里的
# ObjectStat/PresignedUpload 一致。docs/rebuild/07 §2.3 给的 ModelDelta 示例是 BaseModel，
# 是文档早于 06 定下这条约定之前的遗留，执行记录里已经记了这处偏离。


@dataclass(frozen=True, slots=True)
class ModelImage:
    """一张要发给模型的图片，以 **raw base64 + media_type** 承载，不是 data URL、不是对象 key。

    三协议里 Anthropic 只收拆开的 ``source={type:"base64", media_type, data}``，另两个收
    data URL；data URL 本身就是这两个字段的一层字符串包装。统一存拆开后的形状，协议层
    就不需要像旧实现 ``anthropicImage()`` 那样再用正则把 data URL 反解一次——那个正则
    是一个只会在"某个网关回传的图带了奇怪参数"时才暴露的失败点。

    ``label`` 是**每张图前面那一行文本标签**（07 §一"图在前，每图前加一行文本标签"，
    Responses 协议是文本在前）。旧实现在协议层写死``下面是原试卷第 N 页：``；这里把文案
    交给调用方，协议层因此不需要知道本产品是做试卷的。
    """

    label: str
    media_type: str  # image/jpeg | image/png | image/gif | image/webp
    data_base64: str


@dataclass(frozen=True, slots=True)
class TokenUsage:
    """归一化后的四档 token。``cached_*`` 是**已经从总数里扣掉**的净值

    （07 §4.1 两种缓存语义中"含在总数内"的那种已经被减掉，"单独上报"的那种原样计入）。
    """

    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    cached_output_tokens: int = 0

    @property
    def is_empty(self) -> bool:
        """四项全零时**不写 usage_records**——旧实现 ``vision-model.ts`` 的同款判定：

        一条四个 0 的记录对账单没有信息量，却会把"这个网关根本不上报用量"这件事
        伪装成"这次调用不花钱"。
        """
        return not (
            self.input_tokens
            or self.output_tokens
            or self.cached_input_tokens
            or self.cached_output_tokens
        )


@dataclass(frozen=True, slots=True)
class ModelPrices:
    """四档每百万 token 单价。``None`` 是"未定价"，**不是 0**（07 §4.2）。

    用 ``Decimal`` 不用 ``float``：``model_profiles`` 的四个价格列是 ``Numeric(12,4)``、
    ``usage_records.cost_cny`` 是 ``Numeric(12,6)``，中间走一趟二进制浮点就会在按月求和时
    漂移出分位。旧实现用 JS number 是没得选，这里有得选。
    """

    input_per_million: Decimal | None = None
    output_per_million: Decimal | None = None
    cached_input_per_million: Decimal | None = None
    cached_output_per_million: Decimal | None = None


@dataclass(frozen=True, slots=True)
class ResolvedModelProfile:
    """一条**已经选定并解密**的模型连接配置——``ModelPort`` 的实现拿到它就能直接发请求，

    不需要再查库、不需要再解密。

    ## API Key 为什么可以出现在一个领域值对象里

    因为它在这里是**数据**不是**能力**：解密动作发生在
    ``jianti_adapters.models.secret_box``，``jianti_domains`` 依然没有任何解密代码、
    没有 ``cryptography`` 依赖。相反，把明文 key 留在 adapters 内部、让 ``ModelPort``
    只收一个 ``profile_id``，会逼着 Port 的实现自己去查库——那样 08 阶段要求的"手写一个
    零 IO 的假 ModelPort"就做不到了（假实现得先有一张 profile 表）。

    ## 怎么保证它不进日志

    类型是 ``pydantic.SecretStr``，不是 ``str``。``repr()`` 出来是
    ``SecretStr('**********')``，``str()`` 是 ``**********``，取真实值必须显式写
    ``.get_secret_value()``——这是 ``jianti_core.config.Settings`` 已经在用的同一个惯例，
    不新造类型。于是本类的 dataclass 自动 ``__repr__``、``logger.info("profile=%s", profile)``、
    pytest 断言失败时打印的 diff、以及异常回溯里的局部变量摘要，四个泄漏口子一次性堵上。

    ``timeout_seconds`` 是**秒**不是毫秒（DB 列是 ``timeout_ms``，在 adapters 边界换算
    一次）——旧实现让毫秒一路流到 ``Math.round(profile.timeoutMs / 1000)`` 的错误文案里，
    换算散落在多处就迟早有一处漏。
    """

    profile_id: UUID
    display_name: str
    protocol: ModelProtocol
    scope: ModelProfileScope
    base_url: str
    model: str
    api_key: SecretStr
    timeout_seconds: float
    is_multimodal: bool
    prices: ModelPrices


@dataclass(frozen=True, slots=True)
class UsageContext:
    """这次调用在账单里算谁头上、算哪一类。由调用方（08 的识题服务、11 的变式服务）填写。

    它是 ``ModelCallRequest`` 的一个字段而不是某个 billing 专用参数，是 ``ensure_quota``/
    ``record_usage_safe`` 能被做成一个 ``ModelPort`` 装饰器的前提（见
    ``jianti_adapters.models.metered``）——领域服务只需要**声明用途**，不需要认识
    ``jianti_domains.billing``（它也不许认识）。
    """

    purpose: UsagePurpose
    document_id: UUID | None = None
    page_number: int | None = None
    #: 同时是配额预检的"预估页数"（07 §5.2 的 ``est_pages``）与落库的 ``page_count``。
    page_count: int = 1


@dataclass(frozen=True, slots=True)
class ModelCallRequest:
    """一次调用的全部输入。``images`` 为空即为纯文本调用——**没有第二个"文本请求"类型**。

    旧实现 ``callTextModel`` 就是拿 ``buildVisionHttpRequest({images: []})`` 实现的，
    "视觉"和"文本"从来不是两种请求，只是 ``images`` 长度不同（见 ``ModelPort`` 的
    docstring）。

    ``temperature``/``max_output_tokens`` 是 ``None`` 时用协议默认（``DEFAULT_TEMPERATURE``
    / 不限）。它们是**按调用**覆盖而不是 profile 上的字段，因为 11 §2.1 要求同一次变式
    工作流里命题 Agent 用 0.35/6000、审校 Agent 用 0/7000，而两者可以是**同一条** profile。
    """

    profile: ResolvedModelProfile
    system: str
    text: str
    meter: UsageContext
    images: tuple[ModelImage, ...] = ()
    json_mode: bool = False
    temperature: float | None = None
    max_output_tokens: int | None = None
