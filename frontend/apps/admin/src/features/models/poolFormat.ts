/**
 * 运营端模型池的协议名表（依赖 api-client 的 `ModelProtocol` 类型，不能放进 domain）。
 * 价格/超时等纯格式化在 `@jianti/domain`。
 */
import type { ModelProtocol } from "@jianti/api-client";

export const PROTOCOL_LABELS: Readonly<Record<ModelProtocol, string>> = {
  "openai-chat-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

export const PROTOCOL_OPTIONS: readonly ModelProtocol[] = [
  "openai-chat-completions",
  "openai-responses",
  "anthropic-messages",
];
