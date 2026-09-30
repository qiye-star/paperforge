/**
 * 模型列表拉取的 `warningCode` → 中文提示（docs/rebuild/10c §3.1）。教师端与运营端共用，
 * 只按 code 取文案；未知码给通用说明。
 */
const WARNINGS: Readonly<Record<string, string>> = {
  list_auth_failed: "服务商拒绝了这个 API Key，请检查是否填对、是否已开通",
  list_not_supported: "该服务商不支持拉取模型列表",
  list_rate_limited: "请求太频繁，服务商暂时限流了，请稍后再试",
  list_provider_error: "服务商那边出错了，暂时拿不到模型列表",
  list_rejected: "服务商拒绝了拉取模型列表的请求（这个 Key 可能没有列模型的权限）",
  list_network_error: "连不上服务商，请检查 Base URL 与网络",
  list_timeout: "服务商响应超时，暂时拿不到模型列表",
  list_invalid_response: "服务商返回的模型列表格式无法识别",
  list_too_large: "服务商返回的模型列表过大，已放弃解析",
  list_redirected: "服务商把请求重定向到了别的地址，为保护 API Key 已停止请求",
  list_empty: "服务商返回的模型列表是空的",
  list_not_supported_by_preset: "该服务商不提供模型列表接口",
};

/** 拉取失败的原因（一句话，不含句号）。未知的码与 `null` 都给一句通用说明。 */
export function discoveryWarningMessage(code: string | null): string {
  if (code && Object.hasOwn(WARNINGS, code)) return WARNINGS[code]!;
  return "没能从服务商拉到模型列表";
}
