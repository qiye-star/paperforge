"""全系统统一的结构化日志：JSON 格式，自动带上请求 id 与租户 id。

两个 ``ContextVar`` 是这个模块存在的理由——``jianti_adapters`` 深处的代码（比如仓储层的一条
慢查询告警）拿不到 ``Request`` 对象，但仍然需要把当前请求的 ``requestId``/``tenantId`` 打进
日志行里，好在一堆并发请求的日志里按请求穿起一条线。``jianti_api.middleware`` 负责在每个请求
开始时 ``.set()`` 它们、请求结束时 ``.reset()``；``jianti_api.deps.current_tenant`` 额外把
``tenant_id_var`` 设一次（鉴权通过之后才知道租户，比 request 级中间件晚一步）。

模块名 ``jianti_core/logging.py`` 会遮蔽标准库的 ``logging``——包内部 ``import logging`` 这一行
依然按绝对导入解析到标准库（Python 3 默认绝对导入），不受影响，这里只是先说明一下，省得被人
当成 bug 报出来。

**永远不要把 ``Authorization`` 头、请求体或含 token 的 query string 打进日志**——
``jianti_api.middleware`` 的 access log 只记 method/path/status/耗时/requestId/tenantId。

``configure_logging()`` 只装配 ``jianti`` 这一个命名空间，不碰根 logger——原因见该函数上方的注释。
"""

from __future__ import annotations

import json
import logging
import re
import sys
from contextvars import ContextVar
from typing import Any

from jianti_core.time import now

request_id_var: ContextVar[str] = ContextVar("request_id", default="")
tenant_id_var: ContextVar[str] = ContextVar("tenant_id", default="")

_CONFIGURED = False


#: URL/表单里以 ``key=value`` 形式出现的凭据（Casdoor 管理 API 把 ``clientSecret`` 放在 query 里，
#: httpx 的 INFO 日志会打印完整 URL）。只抹值，保留键名方便排查。
_SECRET_PARAM = re.compile(
    r"(?i)((?:client[_-]?secret|password|access[_-]?token|refresh[_-]?token)=)[^&\s\"'>]+"
)
REDACTED = "***REDACTED***"


def redact_url_secrets(text: str) -> str:
    return _SECRET_PARAM.sub(lambda m: m.group(1) + REDACTED, text)


class SecretParamFilter(logging.Filter):
    """把日志记录里 ``clientSecret=...`` 之类的 query 参数值抹掉（挂在 httpx/httpcore 上）。"""

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = redact_url_secrets(record.getMessage())
        record.args = None
        return True


class JsonFormatter(logging.Formatter):
    """一行一个 JSON 对象，``ensure_ascii=False``——中文日志内容不要被转义成 Unicode 转义序列。"""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": now().isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "msg": redact_url_secrets(record.getMessage()),
        }
        request_id = request_id_var.get()
        if request_id:
            payload["requestId"] = request_id
        tenant_id = tenant_id_var.get()
        if tenant_id:
            payload["tenantId"] = tenant_id
        if record.exc_info:
            payload["excInfo"] = redact_url_secrets(self.formatException(record.exc_info))
        return json.dumps(payload, ensure_ascii=False)


#: 只装配这一个命名空间，**不碰根 logger**。根 logger 是进程共享的：pytest 自己的日志捕获、
#: uvicorn、alembic、SQLAlchemy 的告警都挂在它上面或经它传播；把 root.handlers 整个换掉会
#: 拆掉 pytest 的捕获 handler，导致 alembic 等第三方库的日志在测试全部通过时也原样打印到
#: 终端，非常吵。挂在 "jianti" 这个专属命名空间下、``propagate=False``，我们自己的
#: access/error 日志（``jianti.access``/``jianti.error``，是它的子 logger）会冒泡到这里为止，
#: 不会再往上传到 root，也不会被其他库的日志污染。
_LOGGER_NAMESPACE = "jianti"


def configure_logging(level: str = "INFO") -> None:
    """装配一次 ``jianti`` 命名空间下的 logger。幂等——重复调用不会叠加 handler。

    ``jianti_api.main`` 在应用装配阶段调用一次。
    """
    global _CONFIGURED  # 模块级单次装配开关，就是要跨调用共享状态
    if _CONFIGURED:
        return

    handler = logging.StreamHandler(stream=sys.stdout)
    handler.setFormatter(JsonFormatter())

    jianti_logger = logging.getLogger(_LOGGER_NAMESPACE)
    jianti_logger.handlers = [handler]
    jianti_logger.setLevel(level.upper())
    jianti_logger.propagate = False

    # httpx/httpcore 不在 jianti 命名空间下；它们的 INFO/DEBUG 日志含完整请求 URL，
    # 而 Casdoor 管理 API 的凭据在 query 里，必须在任何 handler 之前抹掉。
    for name in ("httpx", "httpcore"):
        third_party = logging.getLogger(name)
        if not any(isinstance(f, SecretParamFilter) for f in third_party.filters):
            third_party.addFilter(SecretParamFilter())

    _CONFIGURED = True
