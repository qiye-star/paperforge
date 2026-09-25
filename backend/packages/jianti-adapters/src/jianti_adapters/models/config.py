"""从 ``Settings`` 拆出模型网关需要的配置——目前只有一项：API Key 加密密钥。

镜像 ``jianti_adapters.storage.config`` 的形状（``@dataclass(frozen=True, slots=True)`` +
``@lru_cache(maxsize=1)`` + 缺失时大声失败），但内容单薄得多：模型网关没有 S3 那种
"内网 endpoint / 公网 endpoint / region / 多个桶名"级别的部署差异，只有一个真正因部署
环境而变的量。
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache

from jianti_core.config import settings

#: docs/rebuild/07 §3.2：与旧系统 ``lib/secret-box.ts`` 的最低长度要求一致。
MIN_ENCRYPTION_SECRET_LENGTH = 16


@dataclass(frozen=True, slots=True)
class ModelGatewayConfig:
    encryption_secret: str


@lru_cache(maxsize=1)
def load_model_gateway_config() -> ModelGatewayConfig:
    """密钥缺失或过短时**大声失败**——``ValueError``，不是 ``jianti_core.errors`` 里的

    某个 422（那是给"用户填错了表单"用的；这是服务器没配好，属于进程启动期就该暴露的
    运维问题，见 ``jianti_adapters.storage.config.load_s3_config`` 的同款判断）。
    """
    secret = settings.model_key_encryption_secret.get_secret_value()
    if len(secret) < MIN_ENCRYPTION_SECRET_LENGTH:
        raise ValueError(
            f"MODEL_KEY_ENCRYPTION_SECRET 未配置或长度不足 {MIN_ENCRYPTION_SECRET_LENGTH} 位。"
            "应用运行时需要它来加密/解密租户自带的模型 API Key——在 deploy/.env 里配置一个"
            "足够长的随机字符串（`deploy/.env.example` 已有占位说明）。"
        )
    return ModelGatewayConfig(encryption_secret=secret)
