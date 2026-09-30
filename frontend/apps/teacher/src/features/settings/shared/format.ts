/**
 * 模型配置与用量两页共用的格式化 / 解析工具（docs/rebuild/10c）。价格一律是「人民币 / 百万 Token」。
 *
 * 纯格式化已提升到 `@jianti/domain`（14-FB2，运营端模型池共用），这里原样转出，教师端调用点不变；
 * 只有依赖 api-client 类型的协议名表留在本地。
 */
import type { ModelProtocol } from "@jianti/api-client";

export {
  cachedPriceText,
  contextWindowText,
  dateText,
  dateTimeText,
  DEFAULT_TIMEOUT_SECONDS,
  formatPriceNumber,
  msToSeconds,
  parsePriceInput,
  parseTimeoutSeconds,
  priceInputValue,
  priceText,
  secondsToMs,
  TIMEOUT_MAX_SECONDS,
  TIMEOUT_MIN_SECONDS,
  type ParsedValue,
} from "@jianti/domain";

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
