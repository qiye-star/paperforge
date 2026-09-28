"""领域向外声明的接口（Protocol）。adapters 实现它们，domains 只依赖接口不依赖实现。

由 docs/rebuild/02 第 1.4 节起草的 StoragePort / ModelPort / TaskQueuePort 等，
随 06（存储）/ 07（模型网关）/ 08（任务队列）逐步落地为完整定义。
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol
from uuid import UUID

from jianti_domains.model_calls import ModelCallRequest, TokenUsage
from jianti_domains.storage_keys import PRESIGN_GET_TTL_SECONDS, PRESIGN_PUT_TTL_SECONDS, Bucket


@dataclass(frozen=True, slots=True)
class ObjectStat:
    key: str
    size: int
    content_type: str | None
    etag: str
    last_modified: datetime  # 带时区，UTC


@dataclass(frozen=True, slots=True)
class PresignedUpload:
    """一张浏览器上传票据。

    ``method`` 恒为 ``"POST"``——预签名 PUT 的 URL 没有任何办法限制上传体积（浏览器可以
    对着它 PUT 10GB，只能等对象落地后靠 ``stat()`` 事后拒绝+删除，而 06 §4.6 的 24 小时
    GC 宽限期意味着这些脏字节要在桶里躺一整天）。预签名 POST 的 ``PostPolicy`` 能把
    ``content-length-range``、``Content-Type``、租户元数据一起签进策略，MinIO 会在收到
    超限请求的那一刻就拒绝，不会落一个字节。留着 ``Literal["PUT", "POST"]`` 而不是收窄成
    字面量 ``"POST"``，是让这个类型在未来某个场景确实需要 PUT 时不用改形状——但
    ``jianti_adapters.storage.MinioStorage`` 现在只产出 ``"POST"``，没有第二条代码路径。
    """

    method: Literal["PUT", "POST"]
    url: str
    fields: Mapping[str, str]
    key: str
    expires_at: datetime
    max_bytes: int


class StoragePort(Protocol):
    """见 docs/rebuild/06 §4：预签名直传直读，接口只传 key 与 URL，不做 base64 内联。

    比文档 §4.3 给出的四个方法（presigned_put/presigned_get/stat/delete）多出
    ``get_bytes``/``put_bytes``/``delete_many``/``list_objects``，原因各不相同：

    - ``get_bytes``/``put_bytes``：08 阶段的 worker 要在服务端裁剪题图
      （旧系统 ``app/api/extract/route.ts::prepareAssetCrops`` 证明这一步本来就是服务端做的：
      读页图字节 → 裁剪 → 重新编码 → 落库），预签名 URL 服务不了这种"读一个对象、算一点东西、
      写另一个对象"的服务端到服务端流程。
    - ``delete_many``：批量删除返回**失败**的 key 列表而不是抛异常——MinIO 的
      ``remove_objects`` 是逐对象报错的，调用方（比如文档批量删除）需要知道哪几个失败了，
      不是"全部成功"或"整体抛异常"两个极端。
    - ``list_objects``：06 §4.6 的对象回收（mark-sweep GC）需要枚举一个桶，不能没有这个能力。
      签名是 ``def ... -> AsyncIterator``，不是 ``async def ... -> Sequence``——GC 绝不能把
      整个桶读进内存，调用方必须能 ``async for`` 增量处理。
    """

    async def presigned_upload(
        self,
        key: str,
        *,
        bucket: Bucket,
        content_type: str,
        max_bytes: int,
        tenant_id: UUID,
        expires: int = PRESIGN_PUT_TTL_SECONDS,
    ) -> PresignedUpload:
        """签发一张上传票据。``tenant_id`` 被签进 PostPolicy 的
        ``x-amz-meta-tenant-id`` 字段——对象自身携带一个独立、无法伪造的租户标签
        （因为它在签名覆盖范围内），对 GC 取证和未来的审计都有用。
        """
        ...

    async def presigned_get(
        self,
        key: str,
        *,
        bucket: Bucket,
        expires: int = PRESIGN_GET_TTL_SECONDS,
        download_name: str | None = None,
        content_type: str | None = None,
    ) -> str:
        """公开桶（``Bucket.PUBLIC``）短路成未签名的直链；其余桶返回一个短期预签名 URL。

        ``content_type`` 传入时固定 ``response-content-type``——旧系统
        ``contentTypeForKey()`` 的忠实移植，顺带堵死"存 text/html 当图片"的存储型 XSS：
        浏览器拿到的响应头永远是确认上传时校验过的类型，不是攻击者在上传请求里自称的类型。
        """
        ...

    async def stat(self, key: str, *, bucket: Bucket) -> ObjectStat | None:
        """对象不存在时返回 ``None``，不抛异常——"确认上传时对象还没到"是确认流程里的

        正常情况（浏览器的 POST 可能还在路上），抛异常会逼每个调用方在主路径上写 try/except。
        """
        ...

    async def get_bytes(
        self,
        key: str,
        *,
        bucket: Bucket,
        max_bytes: int,
        offset: int = 0,
        length: int | None = None,
    ) -> bytes:
        """``length`` 传小值时只读一段（校验图片头只需要 64KiB，不需要整张图）。"""
        ...

    async def put_bytes(self, key: str, data: bytes, *, bucket: Bucket, content_type: str) -> ObjectStat:
        """服务端直接写入——08 阶段 worker 落裁剪图、生成的变式题图用这个，不经过预签名。"""
        ...

    async def delete(self, key: str, *, bucket: Bucket) -> None: ...

    async def delete_many(self, keys: Sequence[str], *, bucket: Bucket) -> Sequence[str]:
        """返回删除**失败**的 key；全部成功时返回空序列。"""
        ...

    def list_objects(self, *, bucket: Bucket, prefix: str = "") -> AsyncIterator[ObjectStat]:
        """惰性枚举，供 06 §4.6 的对象回收使用——绝不把整个桶读进内存。"""
        ...


@dataclass(frozen=True, slots=True)
class ModelDelta:
    """三家 SSE 事件归一化后的一帧。

    **没有 ``error`` 字段**——这是对 docs/rebuild/07 §2.3 的刻意偏离（该文档给的是一个带
    ``error: str | None`` 的 ``BaseModel``）。两条理由：

    1. ``backend/CLAUDE.md`` 的全局硬规则是"用类型化异常"。一个 ``error`` 字段意味着每个
       消费者都必须记得 ``if delta.error: raise``——忘了检查的后果是"内容为空但流程成功"，
       是最难查的一类静默失败。旧实现 ``callVisionModelStream`` 拿到 ``event.error`` 的
       第一件事就是 ``throw``，这个字段在旧代码里从来没有真正流出过解析函数。这里让
       ``jianti_domains.billing.stream_events.extract_delta()`` 直接抛 ``ProviderStreamError``。
    2. 形状用 ``@dataclass(frozen=True, slots=True)`` 不用 ``BaseModel``——与 ``ObjectStat``/
       ``PresignedUpload`` 一致。Port DTO 不做校验、不做序列化，pydantic 的能力一样都用不上，
       只多一层元类与一次运行时校验开销。

    ``done=True`` 的那一帧是**终帧**：``HttpModelGateway`` 保证成功路径上恰好产出一帧
    ``done=True``，且 ``usage`` 已经归一化完毕挂在它上面。这条保证让计量装饰器
    （``jianti_adapters.models.metered.MeteredModel``）能在**正常控制流里**写用量，而不是
    在 ``finally`` 里——异步生成器被调用方提前 ``break`` 时抛的是 ``GeneratorExit``，
    在那之后任何 ``await`` 都会变成 "async generator ignored GeneratorExit" 的
    ``RuntimeError``（教师中途关掉页面就会复现）。
    """

    text: str | None = None
    thinking: str | None = None
    done: bool = False
    usage: TokenUsage | None = None


@dataclass(frozen=True, slots=True)
class ModelCallResult:
    """非流式调用的结果。``profile_id``/``model`` 冗余带出来，是因为 11 阶段要求变式运行

    可追溯"命题模型 / 审校模型"，而调用方那时手里往往只剩一个 result。
    """

    text: str
    usage: TokenUsage
    profile_id: UUID
    model: str


class ModelPort(Protocol):
    """见 docs/rebuild/07：三协议适配（Chat Completions / Responses / Anthropic Messages）。

    ## 两个方法，分界是"流式与否"，不是"视觉与否"

    旧系统分成 ``callVisionModelStream`` / ``callVisionModel`` / ``callTextModel`` 三个函数，
    但 ``callTextModel`` 只是 ``buildVisionHttpRequest({images: []})`` 的一个副本——把
    "视觉 vs 文本"当成分界线，代价是三份几乎相同的错误处理，而旧系统已经为此付过账：
    ``text-model.ts`` 漏掉了 ``vision-model.ts`` 里包住用量写入的 try/catch（07 §4.3 点名的
    已知不一致），也漏掉了 400 阶梯里的 thinking 识别。真正的分界线是**响应怎么读**：
    流式要 SSE 解析 + 空闲超时 + 假流式回退，非流式要 ``json.loads`` + 一次性取文本。
    ``images`` 只是 ``ModelCallRequest`` 的一个字段，为空就是纯文本。

    也没有做成"一个方法 + ``stream: bool``"：返回类型会变成
    ``AsyncIterator[ModelDelta] | ModelCallResult``，mypy strict 下每个调用方都要写一次
    ``isinstance`` 收窄，而两个调用方（08 要流、11 要整段）各自只用其中一个分支。

    ## 谁用哪个

    - ``stream``：08 的识题管道。整卷一次请求，边收边喂流式 JSON 解析器、边写进度、
      边刷租约心跳——必须拿到增量，拿不到就退化成"90 秒内看不到任何动静"。
    - ``complete``：11 的命题/审校 Agent（两次调用，各自可用不同 profile 与不同
      ``temperature``/``max_output_tokens``），以及 07 §3.4 的连接测试（走真实多模态路径）。
      这两处都要整段 JSON 才能继续，逐 token 收下来只会多出一份 SSE 依赖，还会把空闲超时
      的语义套到"推理模型先沉默两分钟再一次性吐出来"这种非流式里完全正常的行为上。

    ## 为什么 ``stream`` 是 ``def`` 而不是 ``async def``

    与 ``StoragePort.list_objects`` 同一条理由：声明成 ``def ... -> AsyncIterator[X]`` 时，
    实现方写一个 ``async def`` + ``yield`` 的异步生成器即可满足；写成
    ``async def ... -> AsyncIterator[X]`` 会变成"先 await 拿到一个迭代器再 async for"的两段式，
    调用方多一层 ``await``，且无法用最自然的生成器语法实现。

    ## 这个 Port **不碰数据库**

    旧实现 ``callVisionModel`` 在函数体里 ``recordModelUsage(getSqlite(), ...)``。
    新实现把用量原样返回（流式挂在终帧、非流式挂在结果上），由
    ``jianti_adapters.models.metered.MeteredModel`` 这个同样实现 ``ModelPort`` 的装饰器去写库。
    直接收益是 08 阶段验收要求的那个假实现能真的手写出来：签名里没有一个类型来自
    ``jianti_adapters``，``tests/unit/`` 不需要库、不需要网络就能替换掉整个模型层。
    """

    def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        """流式调用。成功路径以恰好一帧 ``done=True``（且带 ``usage``）结束。

        空闲超时在**帧**这一层而不是**字节**这一层生效：包装的是"取下一个 ModelDelta"
        这个 await，不是 ``aiter_bytes()`` 的每一次 ``__anext__``。旧实现的计时器也只在
        ``textDelta``/``thinkingDelta`` 上重置——按字节重置会让一个每 10 秒吐一帧心跳注释
        的死流永远活着，而心跳帧恰恰是这套网关最常见的行为（07 §2.2）。
        """
        ...

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:
        """非流式调用。没有可解析内容时抛 ``EmptyModelResponseError``（可重试），
        不返回一个空字符串——空内容在旧系统就是靠一句 ``if (!content) throw`` 挡住的，
        把它留给调用方判断等于把同一个 if 抄 N 遍。
        """
        ...


class TaskQueuePort(Protocol):
    """见 docs/rebuild/08：arq 任务入队，租约状态机由 domains 定义、adapters 实现。"""

    async def enqueue_extraction(
        self, *, tenant_id: UUID, document_id: UUID, delay_seconds: float = 0.0
    ) -> bool:
        """入队一次识题任务信号。返回是否成功入队（False 表示已有同一 document_id 的

        任务在队列中或正在运行，调用方不需要处理这个信号为失败——它只是意味着
        无需重复入队）。
        """
        ...

    async def enqueue_grading(self, *, tenant_id: UUID, run_id: UUID) -> bool:
        """入队一次批改任务信号（docs/plan/13 R6：队列 ``jianti:grade``，job id ``grade:{run_id}``）。

        返回值语义同 ``enqueue_extraction``：``False`` 只表示同一运行的信号已在队列里，不是失败——
        真正的派发由 ``grading_runs`` 的租约状态机与周期性 ``grading_dispatch_tick`` 兜底。
        """
        ...
