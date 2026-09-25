"""进度事件的形状与 Redis 频道/计数器 key 语法。docs/rebuild/08 stage 08 T13。

``ProgressEvent`` 是通过 Redis pub/sub 传递的**实时增量**；``ProgressSnapshot`` 是
``load_snapshot()``（见 ``progress.py``）从 ``document_jobs``/``documents``/
``tenant_settings`` 三张表读出的**权威快照**——两者刻意分开，理由见
``progress.py`` 模块 docstring「顺序就是全部诀窍」一节。

## 频道与计数器 key

- ``jianti:progress:doc:{tenant_id}:{document_id}``——单文档的全部事件（phase/question/
  job/done 一个不漏）。
- ``jianti:progress:queue:{tenant_id}``——租户队列总览，只收 ``job``/``done``（见
  ``progress.py::ProgressBus.publish``），避免逐题事件把队列列表刷屏。
- ``jianti:progress:seq:{document_id}``——``INCR`` 计数器，``EXPIRE 86400`` 秒（24 小时,
  与 ``jianti_domains.storage_keys.UPLOAD_GRACE_HOURS`` 同一量级的"宽限期"惯例，见
  ``progress.py`` 里的 ``_SEQ_TTL_SECONDS``）。

``tenant_id`` 是频道名的一段——这是"租户隔离是结构性的"两层防御里的第一层：订阅者
物理上收不到别的租户发布到别的频道的消息（第二层是订阅前的 404 校验，在未来的 SSE
端点里做，不在这个模块）。

## JSON 编码约定

``UUID`` 编码成字符串，``datetime`` 编码成 ``isoformat()``——这是 ``fastapi``/
``pydantic`` 默认序列化器的同一套约定（本仓库没有另外定义过 datetime 的 JSON 编码
规则，如 ``jianti_adapters.db.engine`` 的 ``json_serializer`` 只管 JSONB 列的保序,
不涉及 datetime）,这里照搬而不是另起一套。``from_json`` 额外接受 ``bytes``——
Redis 连接如果没开 ``decode_responses``，pub/sub 消息体会是 bytes,``json.loads``
原生支持,不需要调用方先手动 decode。
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

#: 六种事件（含 ProgressSnapshot 不通过这个 Literal 直接传输,但 kind="snapshot" 的
#: ProgressEvent 会把它整个塞进 ``snapshot`` 字段）。
ProgressEventKind = Literal["snapshot", "phase", "question", "job", "done"]


def doc_channel(tenant_id: UUID, document_id: UUID) -> str:
    return f"jianti:progress:doc:{tenant_id}:{document_id}"


def queue_channel(tenant_id: UUID) -> str:
    return f"jianti:progress:queue:{tenant_id}"


def seq_key(document_id: UUID) -> str:
    return f"jianti:progress:seq:{document_id}"


def _json_default(obj: Any) -> Any:
    if isinstance(obj, UUID):
        return str(obj)
    if isinstance(obj, datetime):
        return obj.isoformat()
    raise TypeError(f"{type(obj).__name__} 不能被 JSON 序列化")


def _parse_optional_datetime(raw: Any) -> datetime | None:
    return datetime.fromisoformat(raw) if raw else None


@dataclass(frozen=True, slots=True)
class ProgressEvent:
    """一条通过 Redis pub/sub 传输的进度增量。

    ``kind`` 由 ``ProgressBus.publish()`` 根据调用时传入的关键字参数推断（规则见该方法
    docstring），不是调用方显式指定的——这样调用方（``SqlExtractionRepository``）不需要
    知道"我这次调用应该是什么 kind"，只管把业务上有的字段传过去。

    ``snapshot`` 只在 ``kind="snapshot"`` 时非空——未来的 SSE 端点（T15）在订阅建立后
    自己读一次 ``load_snapshot()``，把结果（一般是 ``dataclasses.asdict(progress_snapshot)``）
    塞进这个字段,连同 ``current_seq()`` 读到的 ``seq0`` 一起,合成第一条 ``event: snapshot``
    发给客户端——这个类本身不生产 snapshot 事件（见 ``progress.py::ProgressBus.subscribe``
    docstring）。
    """

    seq: int
    kind: ProgressEventKind
    tenant_id: UUID
    document_id: UUID
    at: datetime
    phase: str | None = None
    message: str | None = None
    number: str | None = None
    total: int | None = None
    completed_count: int | None = None
    percent: int | None = None
    status: str | None = None
    attempt: int | None = None
    next_attempt_at: datetime | None = None
    last_error: str | None = None
    snapshot: Mapping[str, Any] | None = None

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=False, default=_json_default)

    @classmethod
    def from_json(cls, raw: str | bytes) -> ProgressEvent:
        data = json.loads(raw)
        return cls(
            seq=data["seq"],
            kind=data["kind"],
            tenant_id=UUID(data["tenant_id"]),
            document_id=UUID(data["document_id"]),
            at=datetime.fromisoformat(data["at"]),
            phase=data.get("phase"),
            message=data.get("message"),
            number=data.get("number"),
            total=data.get("total"),
            completed_count=data.get("completed_count"),
            percent=data.get("percent"),
            status=data.get("status"),
            attempt=data.get("attempt"),
            next_attempt_at=_parse_optional_datetime(data.get("next_attempt_at")),
            last_error=data.get("last_error"),
            snapshot=data.get("snapshot"),
        )


@dataclass(frozen=True, slots=True)
class ProgressSnapshot:
    """``load_snapshot()`` 从 ``document_jobs``/``documents``/``tenant_settings`` 三张表

    联查出的权威快照——重连时先发这个,再发严格更新的增量（见 ``progress.py`` 模块
    docstring）。字段命名对齐 T15 的 ``DocumentProgress(CamelModel)``,后者用
    ``DocumentProgress.model_validate(snapshot, from_attributes=True)`` 直接从这个
    dataclass 转换,字段名一个都不能改。

    ``max_attempts`` 不来自任何一张表的某一列——它是全局配置
    ``jianti_core.config.settings.extraction_max_attempts``,不是按任务/按租户存储的值。

    ``worker_alive``：``lease_expires_at is not None and lease_expires_at > now()``。
    ``False`` 且 ``job_status == 'processing'`` 时前端据此提示 worker_required
    （租约过期但状态还没被下一次派发/回收扫过来）。

    ``seq`` 默认 0——``load_snapshot()`` 只读数据库,拿不到 Redis 计数器当前值,调用方
    （T15）需要自己先 ``await bus.current_seq(document_id)`` 再把结果通过
    ``load_snapshot(..., seq=seq0)`` 传进来（见 ``progress.py::load_snapshot`` 参数
    docstring）。
    """

    document_id: UUID
    job_status: str
    document_status: str
    phase: str | None
    message: str | None
    attempt: int
    max_attempts: int
    next_attempt_at: datetime | None
    last_error: str | None
    question_total: int | None
    completed_question_numbers: list[dict[str, str]]
    completed_count: int
    percent: int
    lease_expires_at: datetime | None
    worker_alive: bool
    paused: bool
    pause_reason: str | None
    failure_streak: int
    seq: int
    updated_at: datetime


__all__ = [
    "ProgressEvent",
    "ProgressEventKind",
    "ProgressSnapshot",
    "doc_channel",
    "queue_channel",
    "seq_key",
]
