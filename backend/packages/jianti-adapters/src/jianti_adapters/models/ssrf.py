"""Base URL 的 SSRF 防护里**需要真正做网络 I/O** 的那一半：DNS 解析 + 私有网段判定 +

重定向后复查。纯语法校验（格式、HTTPS 强制、本机例外）在
``jianti_domains.billing.base_url``——那边不能 import ``socket``/``httpx``
（domain-purity 契约禁止），这半留在这里。

07 §3.3：只对 ``tenant``/``personal`` scope 的配置做这层限制；``platform`` scope 由运营
负责，调用方（``jianti_adapters.models.registry``）在保存/使用 profile 时按 scope 决定
要不要调用这个模块。
"""

from __future__ import annotations

import socket
from collections.abc import Callable, Iterable
from ipaddress import ip_address
from urllib.parse import urlsplit

import httpx

from jianti_core.errors import ModelRedirectBlockedError, PrivateNetworkBaseUrlError
from jianti_domains.billing.base_url import LOCAL_HOSTNAMES

#: 解析一个主机名到它的全部 IP 地址（IPv4 与 IPv6 都算）。签名做成可注入的 Callable——
#: 不是让调用方传别的实现取乐，是因为单测必须**断网可跑**（backend/tests/CLAUDE.md），
#: 真去解析域名会让测试结果依赖当时的网络状况与 DNS 响应，与"断网可跑"直接冲突。
ResolveFn = Callable[[str], Iterable[str]]


def resolve_hostname(hostname: str) -> list[str]:
    """默认的真实解析实现：``socket.getaddrinfo`` 拿到该主机名当前解析出的全部地址。

    解析失败（域名不存在等）时让 ``socket.gaierror`` 原样冒泡——那是网络错误
    （``jianti_adapters.models.errors.wrap_transport_error`` 会把它归为
    ``model_network_error``），不是这个函数的关切。
    """
    infos = socket.getaddrinfo(hostname, None)
    return sorted({str(info[4][0]) for info in infos})


def _is_private_or_reserved(ip_text: str) -> bool:
    """07 §3.3 点名的网段（10/8、172.16/12、192.168/16、169.254/16、fd00::/8）都被

    ``ipaddress`` 标准库的 ``is_private``/``is_link_local`` 覆盖；额外加上
    ``is_loopback``（防的是"公网域名 DNS 重绑定到 127.0.0.1"这类攻击——环回地址不在
    07 §3.3 的字面清单里，但显然也不该被一个"看起来是公网域名"的 base URL 解析到）。
    """
    address = ip_address(ip_text)
    return address.is_private or address.is_loopback or address.is_link_local or address.is_reserved


def assert_public_host(url: str, *, resolve: ResolveFn = resolve_hostname) -> None:
    """校验一个 URL 的主机名不会解析到私有/环回/链路本地网段。

    ``LOCAL_HOSTNAMES``（``localhost``/``127.0.0.1``/``::1``）直接放行、不解析——那三个
    是 ``jianti_domains.billing.base_url.normalize_base_url`` 已经明确允许的"本机例外"
    （允许用 HTTP），如果这里再把它们当成私有网段拒绝，那条例外就自相矛盾了。其余任何
    主机名——哪怕字面量看起来是公网域名——只要解析结果落进私有网段就拒绝，防的正是
    DNS 重绑定攻击。
    """
    hostname = urlsplit(url).hostname
    if hostname is None or hostname in LOCAL_HOSTNAMES:
        return
    try:
        ip_address(hostname)
    except ValueError:
        addresses = list(resolve(hostname))
    else:
        addresses = [hostname]  # base URL 里直接写了字面量 IP，不需要再走 DNS
    for address in addresses:
        if _is_private_or_reserved(address):
            raise PrivateNetworkBaseUrlError()


def assert_response_not_redirected_to_private_network(
    response: httpx.Response, *, resolve: ResolveFn = resolve_hostname
) -> None:
    """调用完成后复查 ``httpx`` 实际请求的最终 URL（跟随重定向之后）。

    07 §3.3："拒绝重定向到私有网段（``follow_redirects`` 后复查最终地址）"——保存配置时
    校验的是用户填的 base URL，但网关允许的重定向可能把请求带到别的主机。这里抛
    ``ModelRedirectBlockedError``（07 §2.4 决定的 code），不是 ``PrivateNetworkBaseUrlError``
    ——后者是"保存配置时的输入校验"语义，这里已经是调用途中，没有"请求参数"可指摘。
    """
    try:
        assert_public_host(str(response.url), resolve=resolve)
    except PrivateNetworkBaseUrlError as exc:
        raise ModelRedirectBlockedError() from exc
