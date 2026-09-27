/**
 * 服务商图标：`@lobehub/icons-static-svg`（MIT，docs/rebuild/10c §一）。键是模板里的 `logo` 字段。
 *
 * 逐个静态 import（Vite 把 `*.svg` 解析成资源 URL），不做动态拼路径——只打包这 12 个文件，
 * 包里其余上千个图标不进产物。
 */
import claudeColor from "@lobehub/icons-static-svg/icons/claude-color.svg";
import deepseekColor from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import doubaoColor from "@lobehub/icons-static-svg/icons/doubao-color.svg";
import geminiColor from "@lobehub/icons-static-svg/icons/gemini-color.svg";
import kimiColor from "@lobehub/icons-static-svg/icons/kimi-color.svg";
import minimaxColor from "@lobehub/icons-static-svg/icons/minimax-color.svg";
import ollama from "@lobehub/icons-static-svg/icons/ollama.svg";
import openai from "@lobehub/icons-static-svg/icons/openai.svg";
import openrouter from "@lobehub/icons-static-svg/icons/openrouter.svg";
import qwenColor from "@lobehub/icons-static-svg/icons/qwen-color.svg";
import siliconcloudColor from "@lobehub/icons-static-svg/icons/siliconcloud-color.svg";
import zhipuColor from "@lobehub/icons-static-svg/icons/zhipu-color.svg";

export const PROVIDER_LOGO_KEYS = [
  "openai",
  "claude-color",
  "gemini-color",
  "deepseek-color",
  "qwen-color",
  "zhipu-color",
  "kimi-color",
  "doubao-color",
  "minimax-color",
  "siliconcloud-color",
  "openrouter",
  "ollama",
] as const;

export type ProviderLogoKey = (typeof PROVIDER_LOGO_KEYS)[number];

const LOGOS: Readonly<Record<ProviderLogoKey, string>> = {
  openai,
  "claude-color": claudeColor,
  "gemini-color": geminiColor,
  "deepseek-color": deepseekColor,
  "qwen-color": qwenColor,
  "zhipu-color": zhipuColor,
  "kimi-color": kimiColor,
  "doubao-color": doubaoColor,
  "minimax-color": minimaxColor,
  "siliconcloud-color": siliconcloudColor,
  openrouter,
  ollama,
};

/** 图标 URL；没有对应图标（如「自定义」）时返回 `null`，由调用方渲染首字母头像。 */
export function providerLogoUrl(logo: string | null | undefined): string | null {
  if (!logo || !Object.hasOwn(LOGOS, logo)) return null;
  return LOGOS[logo as ProviderLogoKey];
}
