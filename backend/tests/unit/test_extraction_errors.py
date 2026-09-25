"""流事件协议违约必须是一个可重试的类型化异常，而不是裸 Exception。"""
from jianti_core.errors import ExtractionProtocolError, ModelError


def test_protocol_error_is_a_retryable_model_error() -> None:
    exc = ExtractionProtocolError("模型重复输出 done 事件")
    assert isinstance(exc, ModelError)          # worker 的重试驱动认的是这一支
    assert exc.code == "extraction_protocol_error"
    assert exc.retryable is True
    assert exc.status == 502
