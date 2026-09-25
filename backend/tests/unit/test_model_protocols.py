"""三协议请求体构造的黄金测试。对照 `lib/model-protocols.ts::buildVisionHttpRequest`

第 66-145 行逐字段核对——**含图文顺序差异**：只有 Anthropic 把图片放在前面、原文文本放在
数组最后；Chat Completions 与 Responses 都是"文本在前，带标签的图在后"（见
``jianti_domains.billing.protocols`` 的模块 docstring，也是 docs/rebuild/07 执行记录里
改正过的一处文档笔误）。
"""

from __future__ import annotations

from decimal import Decimal
from uuid import uuid4

from pydantic import SecretStr

from jianti_domains.billing.protocols import (
    build_request,
    compatibility_body,
    endpoint_for_protocol,
)
from jianti_domains.model_calls import (
    ANTHROPIC_DEFAULT_MAX_TOKENS,
    DEFAULT_TEMPERATURE,
    ModelCallRequest,
    ModelImage,
    ModelPrices,
    ModelProfileScope,
    ModelProtocol,
    ResolvedModelProfile,
    UsageContext,
    UsagePurpose,
)


def _profile(protocol: ModelProtocol, base_url: str = "https://api.example.com/v1") -> ResolvedModelProfile:
    return ResolvedModelProfile(
        profile_id=uuid4(),
        display_name="测试模型",
        protocol=protocol,
        scope=ModelProfileScope.PERSONAL,
        base_url=base_url,
        model="test-model",
        api_key=SecretStr("sk-test-12345"),
        timeout_seconds=90.0,
        is_multimodal=True,
        prices=ModelPrices(),
    )


def _image(page: int) -> ModelImage:
    return ModelImage(
        label=f"下面是原试卷第 {page} 页：",
        media_type="image/png",
        data_base64="ZmFrZS1pbWFnZS1kYXRh",
    )


def _request(
    protocol: ModelProtocol,
    *,
    images: tuple[ModelImage, ...] = (),
    json_mode: bool = False,
    temperature: float | None = None,
    max_output_tokens: int | None = None,
) -> ModelCallRequest:
    return ModelCallRequest(
        profile=_profile(protocol),
        system="你是一位阅卷老师。",
        text="请识别这道题目。",
        meter=UsageContext(purpose=UsagePurpose.PAGE_EXTRACTION),
        images=images,
        json_mode=json_mode,
        temperature=temperature,
        max_output_tokens=max_output_tokens,
    )


# ── endpoint_for_protocol：幂等拼接 ──────────────────────────────────────


def test_endpoint_appends_suffix_when_missing() -> None:
    assert (
        endpoint_for_protocol("https://api.example.com/v1", ModelProtocol.OPENAI_CHAT_COMPLETIONS)
        == "https://api.example.com/v1/chat/completions"
    )
    assert (
        endpoint_for_protocol("https://api.example.com/v1", ModelProtocol.OPENAI_RESPONSES)
        == "https://api.example.com/v1/responses"
    )
    assert (
        endpoint_for_protocol("https://api.example.com/v1", ModelProtocol.ANTHROPIC_MESSAGES)
        == "https://api.example.com/v1/messages"
    )


def test_endpoint_is_idempotent_when_full_url_already_given() -> None:
    """用户粘贴完整 URL 或只粘贴 base URL 都能工作——不会重复追加后缀。"""
    full = "https://api.example.com/v1/chat/completions"
    assert endpoint_for_protocol(full, ModelProtocol.OPENAI_CHAT_COMPLETIONS) == full


def test_endpoint_strips_trailing_slash_before_matching() -> None:
    assert (
        endpoint_for_protocol("https://api.example.com/v1/", ModelProtocol.OPENAI_RESPONSES)
        == "https://api.example.com/v1/responses"
    )


# ── 图文顺序：三协议的真实排布，不是文档曾经写错的那个版本 ──────────────


def test_anthropic_puts_images_first_and_original_text_last() -> None:
    request = _request(ModelProtocol.ANTHROPIC_MESSAGES, images=(_image(1), _image(2)))
    spec = build_request(request, stream=False)
    content = spec.body["messages"][0]["content"]
    # 2 张图 × (标签文本块 + 图片块) + 1 个原文文本块 = 5 个块，原文在最后一个。
    assert len(content) == 5
    assert content[0] == {"type": "text", "text": "下面是原试卷第 1 页："}
    assert content[1]["type"] == "image"
    assert content[1]["source"] == {
        "type": "base64",
        "media_type": "image/png",
        "data": "ZmFrZS1pbWFnZS1kYXRh",
    }
    assert content[2] == {"type": "text", "text": "下面是原试卷第 2 页："}
    assert content[3]["type"] == "image"
    assert content[4] == {"type": "text", "text": "请识别这道题目。"}


def test_responses_puts_instructions_text_first_then_labeled_images() -> None:
    spec = build_request(_request(ModelProtocol.OPENAI_RESPONSES, images=(_image(1),)), stream=False)
    content = spec.body["input"][0]["content"]
    assert content[0] == {"type": "input_text", "text": "请识别这道题目。"}
    assert content[1] == {"type": "input_text", "text": "下面是原试卷第 1 页："}
    assert content[2]["type"] == "input_image"
    assert content[2]["image_url"] == "data:image/png;base64,ZmFrZS1pbWFnZS1kYXRh"
    assert content[2]["detail"] == "high"


def test_chat_completions_puts_main_text_first_then_labeled_images() -> None:
    """与 Responses 同构，**不是**文档曾经写的"图在前"——见模块 docstring 的说明。"""
    spec = build_request(
        _request(ModelProtocol.OPENAI_CHAT_COMPLETIONS, images=(_image(1),)), stream=False
    )
    content = spec.body["messages"][1]["content"]
    assert content[0] == {"type": "text", "text": "请识别这道题目。"}
    assert content[1] == {"type": "text", "text": "下面是原试卷第 1 页："}
    assert content[2]["type"] == "image_url"
    assert content[2]["image_url"] == {
        "url": "data:image/png;base64,ZmFrZS1pbWFnZS1kYXRh",
        "detail": "high",
    }


# ── 系统提示的位置：三协议各不相同 ───────────────────────────────────────


def test_system_prompt_placement_per_protocol() -> None:
    anthropic = build_request(_request(ModelProtocol.ANTHROPIC_MESSAGES), stream=False)
    assert anthropic.body["system"] == "你是一位阅卷老师。"
    assert anthropic.body["messages"][0]["role"] == "user"  # 不作为一条独立 message

    responses = build_request(_request(ModelProtocol.OPENAI_RESPONSES), stream=False)
    assert responses.body["instructions"] == "你是一位阅卷老师。"

    chat = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS), stream=False)
    assert chat.body["messages"][0] == {"role": "system", "content": "你是一位阅卷老师。"}


# ── 认证头 ───────────────────────────────────────────────────────────────


def test_auth_headers_per_protocol() -> None:
    anthropic = build_request(_request(ModelProtocol.ANTHROPIC_MESSAGES), stream=False)
    assert anthropic.headers["x-api-key"] == "sk-test-12345"
    assert anthropic.headers["anthropic-version"] == "2023-06-01"
    assert "authorization" not in anthropic.headers

    responses = build_request(_request(ModelProtocol.OPENAI_RESPONSES), stream=False)
    assert responses.headers["authorization"] == "Bearer sk-test-12345"

    chat = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS), stream=False)
    assert chat.headers["authorization"] == "Bearer sk-test-12345"


# ── 关闭推理 ─────────────────────────────────────────────────────────────


def test_reasoning_off_per_protocol() -> None:
    anthropic = build_request(_request(ModelProtocol.ANTHROPIC_MESSAGES), stream=False)
    assert "thinking" not in anthropic.body  # 不传即为关闭

    responses = build_request(_request(ModelProtocol.OPENAI_RESPONSES), stream=False)
    assert responses.body["reasoning"] == {"effort": "none"}

    chat = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS), stream=False)
    assert chat.body["reasoning_effort"] == "none"


# ── 最大输出：Anthropic 必填且有默认值，另两个协议不传即不限 ─────────────


def test_anthropic_max_tokens_defaults_when_not_specified() -> None:
    spec = build_request(_request(ModelProtocol.ANTHROPIC_MESSAGES), stream=False)
    assert spec.body["max_tokens"] == ANTHROPIC_DEFAULT_MAX_TOKENS


def test_anthropic_max_tokens_honors_override() -> None:
    spec = build_request(
        _request(ModelProtocol.ANTHROPIC_MESSAGES, max_output_tokens=7000), stream=False
    )
    assert spec.body["max_tokens"] == 7000


def test_responses_and_chat_completions_omit_max_tokens_when_not_specified() -> None:
    responses = build_request(_request(ModelProtocol.OPENAI_RESPONSES), stream=False)
    assert "max_output_tokens" not in responses.body

    chat = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS), stream=False)
    assert "max_tokens" not in chat.body


def test_responses_and_chat_completions_include_max_tokens_when_specified() -> None:
    responses = build_request(
        _request(ModelProtocol.OPENAI_RESPONSES, max_output_tokens=6000), stream=False
    )
    assert responses.body["max_output_tokens"] == 6000

    chat = build_request(
        _request(ModelProtocol.OPENAI_CHAT_COMPLETIONS, max_output_tokens=6000), stream=False
    )
    assert chat.body["max_tokens"] == 6000


# ── temperature 默认 0，可按调用覆盖（11 阶段命题/审校两个 Agent 要用到）───


def test_temperature_defaults_to_zero() -> None:
    for protocol in ModelProtocol:
        spec = build_request(_request(protocol), stream=False)
        assert spec.body["temperature"] == DEFAULT_TEMPERATURE


def test_temperature_override_is_honored() -> None:
    spec = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS, temperature=0.35), stream=False)
    assert spec.body["temperature"] == 0.35


# ── JSON 模式：不同协议不同容器，Anthropic 完全没有 ────────────────────


def test_json_mode_container_per_protocol() -> None:
    responses = build_request(_request(ModelProtocol.OPENAI_RESPONSES, json_mode=True), stream=False)
    assert responses.body["text"] == {"format": {"type": "json_object"}}

    chat = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS, json_mode=True), stream=False)
    assert chat.body["response_format"] == {"type": "json_object"}

    anthropic = build_request(_request(ModelProtocol.ANTHROPIC_MESSAGES, json_mode=True), stream=False)
    assert "text" not in anthropic.body
    assert "response_format" not in anthropic.body


# ── 流式附加字段 ─────────────────────────────────────────────────────────


def test_stream_flag_and_chat_completions_stream_options() -> None:
    chat = build_request(_request(ModelProtocol.OPENAI_CHAT_COMPLETIONS), stream=True)
    assert chat.body["stream"] is True
    assert chat.body["stream_options"] == {"include_usage": True}

    responses = build_request(_request(ModelProtocol.OPENAI_RESPONSES), stream=True)
    assert responses.body["stream"] is True
    assert "stream_options" not in responses.body

    anthropic = build_request(_request(ModelProtocol.ANTHROPIC_MESSAGES), stream=True)
    assert anthropic.body["stream"] is True


def test_non_stream_request_has_no_stream_fields() -> None:
    for protocol in ModelProtocol:
        spec = build_request(_request(protocol), stream=False)
        assert "stream" not in spec.body
        assert "stream_options" not in spec.body


# ── 400 降级第一级：compatibility_body ───────────────────────────────────


def test_compatibility_body_strips_temperature_response_format_and_text() -> None:
    body = {
        "model": "x",
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "text": {"format": {"type": "json_object"}},
        "messages": [],
    }
    fallback = compatibility_body(body)
    assert "temperature" not in fallback
    assert "response_format" not in fallback
    assert "text" not in fallback
    assert fallback["model"] == "x"
    assert fallback["messages"] == []
    # 原始 body 不应被就地修改。
    assert "temperature" in body


def test_compatibility_body_is_a_noop_on_missing_keys() -> None:
    body = {"model": "x"}
    assert compatibility_body(body) == {"model": "x"}


def test_cost_precision_is_decimal_not_float() -> None:
    """经过 build_request 的价格字段本身不参与计算，这里只确认 ModelPrices 用的是

    Decimal——防止将来有人把它改回 float 而不易察觉（该断言真正锁死的行为在
    test_cost.py，这里只是一个交叉引用式的最小防线）。
    """
    prices = ModelPrices(input_per_million=Decimal("1.5"))
    assert isinstance(prices.input_per_million, Decimal)
