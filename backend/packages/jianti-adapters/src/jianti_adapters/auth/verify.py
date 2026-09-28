"""JWT 校验。docs/rebuild/00-ROADMAP.md 风险 R2 的核心防线。

四道闸门，缺一不可：

1. **算法白名单 RS256**。不接受 header 里声明的任意算法——``alg: none`` 与
   HS256/RS256 混淆（拿公钥当 HMAC 密钥）是 JWT 最经典的两个绕过。
2. **强校验 ``iss``**。必须逐字等于 ``CASDOOR_ISSUER``（= compose 里 casdoor 的 ``origin``）。
   不校验的话，任何一个能签 JWT 的服务都能冒充我们的 Casdoor。
3. **强校验 ``aud``**。必须是四个 application 的 clientId 之一。这拦的是「拿另一个
   Casdoor 应用（甚至同一个 Casdoor 上别的项目）的 token 来访问本系统」。
4. **必需 claim 存在性**。``options={"require": [...]}``——少了 ``exp`` 就等于永不过期，
   而 PyJWT 默认「没有 exp 就不检查过期」。

注意这里**不判断运营池与业务池**。那是 ``jianti_api.deps.require_ops`` 的职责，
基于本函数产出的 ``claims.organization``。验签与授权分开，是为了让「token 有效但
不该访问这个端点」能返回 404 而不是 401。
"""

from __future__ import annotations

import logging
from typing import Final

import jwt
from pydantic import ValidationError

from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.jwks import JwksCache, get_jwks_cache
from jianti_core.config import settings
from jianti_core.errors import UnauthenticatedError

_ALGORITHMS = ["RS256"]
_REQUIRED_CLAIMS = ["exp", "iat", "sub", "iss", "aud"]

#: 时钟偏差容差（秒），作用于 ``iat``/``nbf``/``exp``。Casdoor 与本机不在同一台机器上，两边时钟差一两秒
#: 很常见：13 阶段真实栈验收时 Casdoor 快约 1 秒，刚签出的 token 的 ``iat`` 比本机「现在」晚，PyJWT 默认
#: 零容差判 ``ImmatureSignatureError``，登录回调时好时坏地 401。60 秒是 OIDC 实现的常见取值；它只放宽时间
#: 边界，不影响签名 / ``iss`` / ``aud`` 这三道闸门。
CLOCK_SKEW_LEEWAY_SECONDS: Final[int] = 60

#: 验签失败的原因只记在服务端（给客户端的一律是同一个 ``unauthenticated``，见 ``verify_token``）。
#: 只记异常类型与 PyJWT 的说明文字，**不记 token 本身**。
logger = logging.getLogger("jianti.auth")


async def verify_token(token: str, *, cache: JwksCache | None = None) -> TokenClaims:
    """验签并校验一个 access token，返回可信的 claims。任何失败一律 401。

    失败原因**不向客户端区分**（过期 / 签名错 / aud 不对都是同一个 ``unauthenticated``），
    避免把校验细节当成探测工具；具体原因在服务端异常链里（``raise ... from exc``）。
    """
    if not token:
        raise UnauthenticatedError()

    audiences = settings.casdoor_allowed_audiences
    if not audiences:
        # 配置没填就意味着 aud 校验形同虚设，这属于部署事故，必须显式炸掉而不是静默放行。
        raise UnauthenticatedError("认证配置不完整：未配置任何 Casdoor 应用")

    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise UnauthenticatedError() from exc

    if header.get("alg") not in _ALGORITHMS:
        logger.warning("token 验签失败：不接受的算法 %r", header.get("alg"))
        raise UnauthenticatedError()
    kid = header.get("kid")
    if not kid:
        logger.warning("token 验签失败：header 缺 kid")
        raise UnauthenticatedError()

    key = await (cache or get_jwks_cache()).get_key(kid)

    try:
        payload = jwt.decode(
            token,
            key.key,
            algorithms=_ALGORITHMS,
            issuer=settings.casdoor_issuer,
            audience=list(audiences),
            options={"require": _REQUIRED_CLAIMS},
            leeway=CLOCK_SKEW_LEEWAY_SECONDS,
        )
    except jwt.PyJWTError as exc:
        logger.warning("token 验签失败：%s: %s", type(exc).__name__, exc)
        raise UnauthenticatedError() from exc

    try:
        return TokenClaims.model_validate(payload)
    except ValidationError as exc:
        # 验签过了但缺 organization 这类字段——多半是 Casdoor 的 tokenFormat 被改了。
        logger.warning("token 验签通过但 claim 结构不符：%s", [e["loc"] for e in exc.errors()])
        raise UnauthenticatedError() from exc


def is_ops_organization(claims: TokenClaims) -> bool:
    """这个 token 是不是运营池签发的。

    单独抽出来是因为「运营 = organization 等于某个固定值」这条判据在
    ``require_ops`` 与用户镜像的 ``pool`` 赋值两处都要用，两处必须绝对一致——
    一旦分叉，就会出现「镜像成 ops 但访问不了运营端点」或者更糟的反向情况。
    """
    return claims.organization == settings.casdoor_org_ops
