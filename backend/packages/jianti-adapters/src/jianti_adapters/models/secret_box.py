"""API Key 的 AES-GCM 加解密。与旧系统 `lib/secret-box.ts` 算法逐字一致——

密钥直接由 ``SHA-256(secret)`` 派生（**不是** PBKDF2/HKDF），IV 12 字节随机，ciphertext
与 IV 各自 base64 编码存两列。虽然本次重构不迁移旧数据（决策 3），但算法保持一致，
便于将来需要对拍时有据可查（docs/rebuild/07 §3.2）。

``AESGCM.encrypt()``/``.decrypt()`` 的 ciphertext 参数里认证标签（tag）**拼接在密文
末尾**——这与浏览器 Web Crypto API 的 ``crypto.subtle.encrypt``/``decrypt``（旧实现用的
就是这套 API）是同一个约定，两边的密文格式因此逐字节兼容，不需要额外处理 tag。
"""

from __future__ import annotations

import base64
import hashlib
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from jianti_adapters.models.config import ModelGatewayConfig

#: 旧实现 ``crypto.getRandomValues(new Uint8Array(12))``——AES-GCM 推荐的 96 位 IV。
_IV_BYTES = 12


def _derive_key(config: ModelGatewayConfig) -> bytes:
    return hashlib.sha256(config.encryption_secret.encode("utf-8")).digest()


def encrypt_secret(plaintext: str, config: ModelGatewayConfig) -> tuple[str, str]:
    """返回 ``(ciphertext_base64, iv_base64)``，与 ``model_profiles.api_key_ciphertext``/

    ``.api_key_iv`` 两列一一对应。
    """
    key = _derive_key(config)
    iv = os.urandom(_IV_BYTES)
    ciphertext = AESGCM(key).encrypt(iv, plaintext.encode("utf-8"), None)
    return (
        base64.b64encode(ciphertext).decode("ascii"),
        base64.b64encode(iv).decode("ascii"),
    )


def decrypt_secret(ciphertext_base64: str, iv_base64: str, config: ModelGatewayConfig) -> str:
    """解密失败（密钥不对、密文被篡改、IV 对不上）时 ``cryptography`` 抛

    ``cryptography.exceptions.InvalidTag``——这里不捕获、不包装：调用方
    （``jianti_adapters.models.registry``）决定要不要把它归类成配置问题。
    """
    key = _derive_key(config)
    ciphertext = base64.b64decode(ciphertext_base64)
    iv = base64.b64decode(iv_base64)
    plaintext = AESGCM(key).decrypt(iv, ciphertext, None)
    return plaintext.decode("utf-8")
