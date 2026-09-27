"""``ScriptedModel``——``ModelPort`` 的**唯一**假实现，与 ``InMemoryStorage`` 同款定位。

**不解析协议、不拼 body、不认识 httpx**——它存在的理由不是"模拟一个模型"，而是让 08 阶段
的识题服务函数能在 ``tests/unit/``（断网、无库、无容器）里被完整跑通。需要测协议细节的是
``tests/unit/test_model_protocols.py``，那里测的是 ``jianti_domains.billing.protocols``
的纯函数，不经过任何 Port。
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Sequence

from jianti_domains.model_calls import ModelCallRequest
from jianti_domains.ports import ModelCallResult, ModelDelta


class ScriptedModel:
    """按脚本回放一串预先写好的 ``ModelDelta``（``stream()``）或返回一个固定的

    ``ModelCallResult``（``complete()``）。``calls`` 是测试专用的内省清单（不属于
    ``ModelPort`` 契约，同 ``InMemoryStorage.raw_objects`` 的定位）——11 阶段可以用它断言
    "命题调用 temperature=0.35、审校调用 temperature=0 且换了 profile"这类跨调用的行为。
    """

    def __init__(
        self,
        *,
        deltas: Sequence[ModelDelta] = (),
        result: ModelCallResult | None = None,
        results: Sequence[ModelCallResult] = (),
        raises: Exception | None = None,
    ) -> None:
        self._deltas = tuple(deltas)
        self._result = result
        #: 10d：一次任务里有多次 ``complete()``（学科判定 + 逐节标签分类）时按顺序回放；
        #: 用完之后回落到 ``result``（仍为 ``None`` 则报错，与单结果模式一致）。
        self._results = list(results)
        self._raises = raises
        self._calls: list[ModelCallRequest] = []

    @property
    def calls(self) -> Sequence[ModelCallRequest]:
        return tuple(self._calls)

    async def stream(self, request: ModelCallRequest) -> AsyncIterator[ModelDelta]:
        self._calls.append(request)
        if self._raises is not None:
            raise self._raises
        for delta in self._deltas:
            yield delta

    async def complete(self, request: ModelCallRequest) -> ModelCallResult:
        self._calls.append(request)
        if self._raises is not None:
            raise self._raises
        if self._results:
            return self._results.pop(0)
        if self._result is None:
            raise ValueError("ScriptedModel 没有配置 result，无法响应 complete() 调用")
        return self._result
