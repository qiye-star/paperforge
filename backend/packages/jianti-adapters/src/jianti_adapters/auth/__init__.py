"""Casdoor 对接：JWT 校验、JWKS 缓存、OIDC token 交换、用户镜像同步。

docs/rebuild/05（认证与多租户）、docs/rebuild/00-ROADMAP.md 风险 R2（双认证域隔离）。
"""

from jianti_adapters.auth.apps import AppKey, CasdoorApp, allowed_redirect_uris, get_app
from jianti_adapters.auth.claims import TokenClaims
from jianti_adapters.auth.discovery import OidcEndpoints, get_discovery
from jianti_adapters.auth.jwks import JwksCache, get_jwks_cache
from jianti_adapters.auth.membership import SqlMembershipPort
from jianti_adapters.auth.oidc import (
    TokenResponse,
    authorization_endpoint,
    exchange_code,
    logout_url,
    refresh_tokens,
)
from jianti_adapters.auth.sync import get_user, get_user_by_casdoor_id, upsert_user
from jianti_adapters.auth.verify import is_ops_organization, verify_token

__all__ = [
    "AppKey",
    "CasdoorApp",
    "JwksCache",
    "OidcEndpoints",
    "SqlMembershipPort",
    "TokenClaims",
    "TokenResponse",
    "allowed_redirect_uris",
    "authorization_endpoint",
    "exchange_code",
    "get_app",
    "get_discovery",
    "get_jwks_cache",
    "get_user",
    "get_user_by_casdoor_id",
    "is_ops_organization",
    "logout_url",
    "refresh_tokens",
    "upsert_user",
    "verify_token",
]
