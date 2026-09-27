"""选择 ``ModelPort`` 实现。生产/开发都用 ``HttpModelGateway``——没有 ``MODEL_BACKEND``

这类环境变量供切换（同 ``jianti_adapters.storage.factory`` 的论证）：测试用
``app.dependency_overrides[model]`` 覆盖成 ``ScriptedModel(...)``，一个只有测试用得到的
环境变量在生产容器里就是一个活雷——谁不小心传错了值，生产环境悄悄切到假实现，
识题请求会拿到预先写好的固定文本而不是真实模型输出。
"""

from __future__ import annotations

from functools import lru_cache

from jianti_adapters.models.config import load_model_gateway_config
from jianti_adapters.models.discovery import HttpModelDiscovery
from jianti_adapters.models.gateway import HttpModelGateway
from jianti_domains.billing.ports import ModelListingPort
from jianti_domains.ports import ModelPort


@lru_cache(maxsize=1)
def get_model_gateway() -> ModelPort:
    # load_model_gateway_config() 目前只用于在进程启动期尽早暴露"加密密钥没配置"这类
    # 错误——HttpModelGateway 本身不需要它（加解密发生在 registry.py，不在网关里），
    # 这里调用一次纯粹是为了让配置错误在第一次请求模型网关时就报，而不是等到
    # 某个教师保存 API Key 时才第一次触发。
    load_model_gateway_config()
    return HttpModelGateway()


@lru_cache(maxsize=1)
def get_model_discovery() -> ModelListingPort:
    """拉取服务商模型列表（docs/rebuild/10c）。测试用 ``app.dependency_overrides[model_discovery]`` 覆盖。"""
    return HttpModelDiscovery()
