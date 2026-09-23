"""测试专用：自签 RSA 密钥对 + 按 Casdoor JWKS 形状打包的公钥。

不是 fixtures 目录（那是给需要真实文件的测试用的，见 backend/tests/CLAUDE.md），
这是纯内存生成的密钥材料，模块级缓存一次即可——RSA 密钥生成不便宜，同一个测试文件里
多个用例复用同一对密钥没有安全代价（只在进程内存在，进程退出即消失）。
"""

from __future__ import annotations

import base64

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

KID = "test-key-1"

_private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
_public_numbers = _private_key.public_key().public_numbers()


def _b64url_uint(value: int) -> str:
    length = (value.bit_length() + 7) // 8
    return base64.urlsafe_b64encode(value.to_bytes(length, "big")).decode().rstrip("=")


def jwks_document(*, kid: str = KID) -> dict[str, object]:
    """Casdoor ``/.well-known/jwks`` 会返回的形状：``{"keys": [...]}``。"""
    return {
        "keys": [
            {
                "kty": "RSA",
                "use": "sig",
                "kid": kid,
                "alg": "RS256",
                "n": _b64url_uint(_public_numbers.n),
                "e": _b64url_uint(_public_numbers.e),
            }
        ]
    }


def sign(claims: dict[str, object], *, kid: str = KID, headers: dict[str, str] | None = None) -> str:
    """用测试私钥签一个 JWT，header 默认带上匹配的 kid。"""
    hdrs: dict[str, str] = {"kid": kid}
    if headers:
        hdrs.update(headers)
    return jwt.encode(claims, _private_key, algorithm="RS256", headers=hdrs)
