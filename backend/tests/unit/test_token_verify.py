"""``jianti_adapters.auth.verify.verify_token``：风险 R2 的核心防线。

用本地自签的 RSA 密钥对生成 token（见 ``_rsa_fixture.py``），不接触真实 Casdoor——
断网可跑。每个用例都验证「错一处就整体拒绝」，因为这条校验链任何一环松了，
R2（双认证域隔离）就从根上失效。
"""

from __future__ import annotations

import json
import time

import jwt
import pytest

from jianti_adapters.auth.jwks import JwksCache, _CachedKeys
from jianti_adapters.auth.verify import is_ops_organization, verify_token
from jianti_core.config import settings
from jianti_core.errors import UnauthenticatedError
from jianti_core.time import now

from ._rsa_fixture import KID, _private_key, jwks_document, sign

_ISSUER = "https://casdoor.test"
_AUD = "jianti-teacher"


@pytest.fixture(autouse=True)
def _configure_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "casdoor_issuer", _ISSUER)
    monkeypatch.setattr(settings, "casdoor_client_id_teacher", _AUD)
    monkeypatch.setattr(settings, "casdoor_client_id_student", "")
    monkeypatch.setattr(settings, "casdoor_client_id_admin", "")
    monkeypatch.setattr(settings, "casdoor_client_id_admin_ops", "")
    monkeypatch.setattr(settings, "casdoor_org_ops", "jianti-ops")


def _preloaded_cache() -> JwksCache:
    """离线的 JwksCache：直接把测试公钥塞进缓存，不发任何请求。

    这样这个文件测的是"验证逻辑"，与"JWKS 怎么拉、怎么缓存"（test_jwks_cache.py）分开。
    """
    cache = JwksCache(jwks_url="https://unused.test/jwks", ttl_seconds=600)
    key_set = jwt.PyJWKSet.from_dict(jwks_document())
    cache._cached = _CachedKeys(
        keys={key.key_id: key for key in key_set.keys if key.key_id},
        fetched_at_epoch=now().timestamp(),
    )
    return cache


def _valid_claims(**overrides: object) -> dict[str, object]:
    issued = int(time.time())
    claims: dict[str, object] = {
        "sub": "u-teacher-demo",
        "iss": _ISSUER,
        "aud": _AUD,
        "iat": issued,
        "exp": issued + 3600,
        "owner": "jianti-biz",
        "name": "示例教师",
    }
    claims.update(overrides)
    return claims


async def test_valid_token_is_accepted() -> None:
    cache = _preloaded_cache()
    token = sign(_valid_claims())

    claims = await verify_token(token, cache=cache)

    assert claims.sub == "u-teacher-demo"
    assert claims.organization == "jianti-biz"
    assert is_ops_organization(claims) is False


async def test_wrong_issuer_rejected() -> None:
    cache = _preloaded_cache()
    token = sign(_valid_claims(iss="https://evil.example"))

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_wrong_audience_rejected() -> None:
    """拿别的应用（甚至别的项目）的 token 来访问本系统——aud 校验就是拦这个。"""
    cache = _preloaded_cache()
    token = sign(_valid_claims(aud="some-other-app"))

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_expired_token_rejected() -> None:
    cache = _preloaded_cache()
    issued = int(time.time()) - 7200
    token = sign(_valid_claims(iat=issued, exp=issued + 3600))

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_missing_required_claim_rejected() -> None:
    """PyJWT 默认「没有 exp 就不检查过期」——``options={"require": [...]}`` 就是堵这个口子。"""
    cache = _preloaded_cache()
    claims = _valid_claims()
    del claims["exp"]
    token = jwt.encode(claims, _private_key, algorithm="RS256", headers={"kid": KID})

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_none_algorithm_rejected() -> None:
    """经典绕过：把 alg 改成 none，去掉签名。header 白名单必须挡住——我们不依赖库的默认行为。"""
    cache = _preloaded_cache()
    header = jwt.utils.base64url_encode(b'{"alg":"none","typ":"JWT"}').decode()
    payload = jwt.utils.base64url_encode(json.dumps(_valid_claims()).encode()).decode()
    forged = f"{header}.{payload}."

    with pytest.raises(UnauthenticatedError):
        await verify_token(forged, cache=cache)


async def test_hs256_algorithm_confusion_rejected() -> None:
    """算法混淆攻击：header 声明 HS256（把公钥当 HMAC 密钥用），算法白名单必须挡住。"""
    cache = _preloaded_cache()
    forged = jwt.encode(
        _valid_claims(),
        "any-secret-pretending-to-be-a-public-key",
        algorithm="HS256",
        headers={"kid": KID},
    )

    with pytest.raises(UnauthenticatedError):
        await verify_token(forged, cache=cache)


async def test_empty_token_rejected() -> None:
    cache = _preloaded_cache()
    with pytest.raises(UnauthenticatedError):
        await verify_token("", cache=cache)


async def test_kid_not_in_jwks_rejected() -> None:
    cache = _preloaded_cache()
    token = sign(_valid_claims(), kid="a-kid-that-does-not-exist")

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_no_configured_audiences_is_a_hard_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    """部署事故：一个 client id 都没配 = aud 白名单是空集 = 校验形同虚设。必须炸而不是放行。"""
    monkeypatch.setattr(settings, "casdoor_client_id_teacher", "")
    cache = _preloaded_cache()
    token = sign(_valid_claims())

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_is_ops_organization() -> None:
    cache = _preloaded_cache()
    ops_token = sign(_valid_claims(owner="jianti-ops"))

    claims = await verify_token(ops_token, cache=cache)

    assert is_ops_organization(claims) is True


# ── 时钟偏差容差（13 阶段真实栈验收）────────────────────────────────────────────────
# Casdoor 与本机时钟差约 1 秒：Casdoor 刚签的 token 的 iat 常常比本机「现在」晚一秒，PyJWT 零容差时判
# ImmatureSignatureError（"not yet valid (iat)"）→ 登录回调 401「请先登录」，时好时坏。


async def test_token_issued_slightly_in_the_future_is_accepted() -> None:
    cache = _preloaded_cache()
    issued = int(time.time()) + 2
    token = sign(_valid_claims(iat=issued, exp=issued + 3600))

    claims = await verify_token(token, cache=cache)

    assert claims.sub == "u-teacher-demo"


async def test_token_issued_far_in_the_future_is_still_rejected() -> None:
    cache = _preloaded_cache()
    issued = int(time.time()) + 600
    token = sign(_valid_claims(iat=issued, exp=issued + 3600))

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_token_expired_beyond_leeway_is_still_rejected() -> None:
    cache = _preloaded_cache()
    issued = int(time.time()) - 3600
    token = sign(_valid_claims(iat=issued, exp=int(time.time()) - 120))

    with pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)


async def test_rejection_reason_is_logged_server_side_without_the_token(
    caplog: pytest.LogCaptureFixture,
) -> None:
    cache = _preloaded_cache()
    token = sign(_valid_claims(aud="some-other-app"))

    with caplog.at_level("WARNING", logger="jianti.auth"), pytest.raises(UnauthenticatedError):
        await verify_token(token, cache=cache)

    records = [record for record in caplog.records if record.name == "jianti.auth"]
    assert records, "验签失败要在服务端留一条原因"
    message = records[-1].getMessage()
    assert "InvalidAudienceError" in message
    assert token not in message
