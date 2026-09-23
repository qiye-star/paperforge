"""Base URL 校验 + SSRF 防护的黄金测试。07 §3.3：必须 HTTPS（例外只有本机），

拒绝解析到私有网段的域名，重定向后复查最终地址。分两半测——纯语法
（``jianti_domains.billing.base_url``）与需要 DNS 解析的那半
（``jianti_adapters.models.ssrf``，解析函数可注入，断网可跑）。
"""

from __future__ import annotations

import httpx
import pytest

from jianti_adapters.models.ssrf import (
    assert_public_host,
    assert_response_not_redirected_to_private_network,
)
from jianti_core.errors import (
    InsecureModelBaseUrlError,
    InvalidModelBaseUrlError,
    ModelRedirectBlockedError,
    PrivateNetworkBaseUrlError,
)
from jianti_domains.billing.base_url import normalize_base_url

# ── jianti_domains.billing.base_url：纯语法 ───────────────────────────────


def test_accepts_https_url() -> None:
    assert normalize_base_url("https://api.example.com/v1") == "https://api.example.com/v1"


def test_strips_trailing_slash() -> None:
    assert normalize_base_url("https://api.example.com/v1/") == "https://api.example.com/v1"


def test_rejects_http_for_non_local_host() -> None:
    with pytest.raises(InsecureModelBaseUrlError):
        normalize_base_url("http://api.example.com/v1")


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8080/v1",
        "http://127.0.0.1:8080/v1",
        "http://[::1]:8080/v1",  # IPv6 字面量在 URL 里必须带方括号
    ],
)
def test_allows_http_for_local_hosts(url: str) -> None:
    assert normalize_base_url(url) == url


def test_https_is_always_fine_even_for_local_hosts() -> None:
    assert normalize_base_url("https://localhost:8443/v1") == "https://localhost:8443/v1"


@pytest.mark.parametrize("value", ["not-a-url", "", "//missing-scheme.com"])
def test_rejects_malformed_or_unsupported_urls(value: str) -> None:
    """真正"没法解析出 scheme/host"的输入——``InvalidModelBaseUrlError``。"""
    with pytest.raises(InvalidModelBaseUrlError):
        normalize_base_url(value)


def test_rejects_non_https_scheme_as_insecure_not_invalid() -> None:
    """``ftp://`` 是一个格式良好的 URL，只是协议不对——落进"必须 HTTPS"那条规则

    （``InsecureModelBaseUrlError``），不是"格式不合法"（``InvalidModelBaseUrlError``）。
    """
    with pytest.raises(InsecureModelBaseUrlError):
        normalize_base_url("ftp://x.com")


# ── jianti_adapters.models.ssrf：需要 DNS 解析的那半，解析函数可注入 ──────


def test_public_hostname_resolving_to_public_ip_passes() -> None:
    assert_public_host("https://api.example.com/v1", resolve=lambda _: ["93.184.216.34"])


@pytest.mark.parametrize(
    "private_ip",
    [
        "10.0.0.5",  # 10/8
        "172.16.0.5",  # 172.16/12
        "192.168.1.5",  # 192.168/16
        "169.254.0.5",  # 169.254/16 link-local
        "fd00::1",  # fd00::/8
    ],
)
def test_rejects_hostname_resolving_to_private_network(private_ip: str) -> None:
    with pytest.raises(PrivateNetworkBaseUrlError):
        assert_public_host("https://evil.example.com/v1", resolve=lambda _: [private_ip])


def test_rejects_hostname_resolving_to_loopback() -> None:
    """DNS 重绑定攻击：一个看起来是公网域名的主机名解析到 127.0.0.1。"""
    with pytest.raises(PrivateNetworkBaseUrlError):
        assert_public_host("https://evil.example.com/v1", resolve=lambda _: ["127.0.0.1"])


def test_local_hostnames_skip_dns_resolution_entirely() -> None:
    """``localhost``/``127.0.0.1``/``::1`` 直接放行，不调用 resolve——如果调用了，

    这个会抛异常的 resolve 函数会让测试失败，从而证明确实跳过了解析。
    """

    def _boom(_: str) -> list[str]:
        raise AssertionError("不应该对本机例外调用 DNS 解析")

    assert_public_host("http://localhost:8080/v1", resolve=_boom)
    assert_public_host("http://127.0.0.1:8080/v1", resolve=_boom)


def test_literal_ip_in_url_is_checked_without_dns_resolution() -> None:
    """base URL 里直接写字面量 IP（不是域名）时，不应该走 resolve——直接检查这个 IP 本身。"""

    def _boom(_: str) -> list[str]:
        raise AssertionError("字面量 IP 不需要 DNS 解析")

    with pytest.raises(PrivateNetworkBaseUrlError):
        assert_public_host("https://10.0.0.5/v1", resolve=_boom)


def test_a_hostname_resolving_to_multiple_ips_is_rejected_if_any_is_private() -> None:
    assert_public_host_calls = ["93.184.216.34", "10.0.0.1"]  # 混合公网 + 私网
    with pytest.raises(PrivateNetworkBaseUrlError):
        assert_public_host("https://multi.example.com/v1", resolve=lambda _: assert_public_host_calls)


# ── 重定向后复查 ───────────────────────────────────────────────────────────


def test_redirect_to_public_host_is_fine() -> None:
    response = httpx.Response(200, request=httpx.Request("GET", "https://public.example.com/v1"))
    assert_response_not_redirected_to_private_network(response, resolve=lambda _: ["93.184.216.34"])


def test_redirect_to_private_network_is_blocked_with_the_in_flight_code() -> None:
    """途中被重定向到内网——抛的是 ``ModelRedirectBlockedError``，不是

    ``PrivateNetworkBaseUrlError``（后者是"保存配置时"的语义，这里已经是调用途中）。
    """
    response = httpx.Response(200, request=httpx.Request("GET", "https://sneaky.example.com/v1"))
    with pytest.raises(ModelRedirectBlockedError):
        assert_response_not_redirected_to_private_network(response, resolve=lambda _: ["192.168.1.1"])
