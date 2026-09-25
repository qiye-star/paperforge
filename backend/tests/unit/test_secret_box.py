"""API Key 加解密的黄金测试。对照 07 §3.2 与 `lib/secret-box.ts`：AES-GCM，密钥 =

SHA-256(secret)，往返一致，secret 短于 16 位报错。
"""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from pydantic import SecretStr

from jianti_adapters.models.config import ModelGatewayConfig, load_model_gateway_config
from jianti_adapters.models.secret_box import decrypt_secret, encrypt_secret
from jianti_core.config import settings


def _config(secret: str = "a-development-secret-key-12345") -> ModelGatewayConfig:  # noqa: S107
    return ModelGatewayConfig(encryption_secret=secret)


@pytest.fixture(autouse=True)
def _clear_config_cache() -> Iterator[None]:
    """``load_model_gateway_config()`` 是 ``@lru_cache(maxsize=1)``——不同测试各自

    monkeypatch 了 ``settings.model_key_encryption_secret`` 之后，缓存的是第一次调用时
    的结果，不清掉后面的测试会读到别的测试留下的值。
    """
    load_model_gateway_config.cache_clear()
    yield
    load_model_gateway_config.cache_clear()


def test_encrypt_then_decrypt_round_trips() -> None:
    config = _config()
    ciphertext, iv = encrypt_secret("sk-super-secret-api-key", config)
    assert decrypt_secret(ciphertext, iv, config) == "sk-super-secret-api-key"


def test_ciphertext_and_iv_are_base64_and_not_the_plaintext() -> None:
    config = _config()
    ciphertext, iv = encrypt_secret("sk-super-secret-api-key", config)
    assert "sk-super-secret-api-key" not in ciphertext
    assert ciphertext != iv


def test_each_encryption_uses_a_fresh_random_iv() -> None:
    """同一段明文两次加密应该产生不同的 IV 与不同的密文——重放/比对攻击的基本防线。"""
    config = _config()
    ciphertext_a, iv_a = encrypt_secret("same-plaintext", config)
    ciphertext_b, iv_b = encrypt_secret("same-plaintext", config)
    assert iv_a != iv_b
    assert ciphertext_a != ciphertext_b


def test_decrypt_fails_with_wrong_encryption_secret() -> None:
    ciphertext, iv = encrypt_secret("sk-secret", _config("secret-one-is-long-enough"))
    with pytest.raises(Exception):  # noqa: B017 -- cryptography 的 InvalidTag，不需要精确类型
        decrypt_secret(ciphertext, iv, _config("secret-two-is-long-enough"))


def test_decrypt_fails_when_ciphertext_is_tampered() -> None:
    config = _config()
    ciphertext, iv = encrypt_secret("sk-secret", config)
    tampered = ciphertext[:-4] + ("AAAA" if not ciphertext.endswith("AAAA") else "BBBB")
    with pytest.raises(Exception):  # noqa: B017
        decrypt_secret(tampered, iv, config)


def test_empty_string_round_trips_too() -> None:
    config = _config()
    ciphertext, iv = encrypt_secret("", config)
    assert decrypt_secret(ciphertext, iv, config) == ""


def test_unicode_plaintext_round_trips() -> None:
    config = _config()
    ciphertext, iv = encrypt_secret("密钥含中文-🔑-emoji", config)
    assert decrypt_secret(ciphertext, iv, config) == "密钥含中文-🔑-emoji"


# ── load_model_gateway_config：secret 短于 16 位报错（07 验收清单第 7 条）────


def test_load_config_rejects_secret_shorter_than_sixteen_chars(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "model_key_encryption_secret", SecretStr("too-short"))
    with pytest.raises(ValueError, match="MODEL_KEY_ENCRYPTION_SECRET"):
        load_model_gateway_config()


def test_load_config_rejects_empty_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "model_key_encryption_secret", SecretStr(""))
    with pytest.raises(ValueError, match="MODEL_KEY_ENCRYPTION_SECRET"):
        load_model_gateway_config()


def test_load_config_accepts_secret_at_exactly_sixteen_chars(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "model_key_encryption_secret", SecretStr("exactly-16-chars"))
    config = load_model_gateway_config()
    assert config.encryption_secret == "exactly-16-chars"  # noqa: S105
