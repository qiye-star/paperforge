"""Base URL 的**纯语法**校验：格式、HTTPS 强制、本机例外、去尾斜杠。

对照 `lib/model-profiles.ts::validateModelBaseUrl` 移植。**DNS 解析与私有网段判定不在这里**
——那需要真正发起网络解析（``socket``/``httpx``），domain-purity 契约不允许 ``jianti_domains``
碰这类 IO，落在 ``jianti_adapters.models.ssrf``。这个模块只管"这段文本本身，不查网络，
能不能通过"，07 §3.3 说的"SSRF 防护"是这个模块 + ``ssrf.py`` 两半拼起来的结果。
"""

from __future__ import annotations

from urllib.parse import urlsplit, urlunsplit

from jianti_core.errors import InsecureModelBaseUrlError, InvalidModelBaseUrlError

#: 公开（不带下划线前缀）——``jianti_adapters.models.ssrf`` 复用同一个集合：一个主机名
#: 在这里被判定为"本机例外"（允许 HTTP），SSRF 的私有网段拒绝就不该在后面又把它拦下来，
#: 两处必须是同一份定义，不能各自维护一份容易失焦的拷贝。
LOCAL_HOSTNAMES = frozenset({"localhost", "127.0.0.1", "::1"})


def normalize_base_url(value: str) -> str:
    """校验并规整一个用户填写的 API Base URL。

    - 必须能解析成一个带 scheme + host 的 URL，否则 ``InvalidModelBaseUrlError``（422）。
    - 必须是 HTTPS；例外只有 ``localhost``/``127.0.0.1``/``::1``（本机可以用 HTTP），
      否则 ``InsecureModelBaseUrlError``（422）。旧实现 ``validateModelBaseUrl`` 的
      直接移植。
    - 去掉末尾的斜杠，与 ``endpoint_for_protocol`` 的幂等拼接约定一致。
    """
    scheme, netloc, path, query, fragment = urlsplit(value)
    hostname = urlsplit(value).hostname
    if not scheme or not netloc or hostname is None:
        raise InvalidModelBaseUrlError()
    is_local = hostname in LOCAL_HOSTNAMES
    if scheme != "https" and not (is_local and scheme == "http"):
        raise InsecureModelBaseUrlError()
    return urlunsplit((scheme, netloc, path.rstrip("/"), query, fragment))
