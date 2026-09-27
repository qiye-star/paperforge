/**
 * `ApiError.code` → 中文提示，以及模型列表拉取的 `warningCode` → 中文提示（docs/rebuild/10c §3.1）。
 *
 * 只按 `code` 分支；`detail` 只在兜底分支里**原样展示**给人看，从不参与判断（frontend/CLAUDE.md）。
 */
import { ApiError, type DiscoverModelsResult } from "@jianti/api-client";

export type ErrorField = "displayName" | "baseUrl";

export interface DescribedError {
  code: string | null;
  message: string;
  /** 附在 `message` 后面展示的服务端说明；已有专门文案的错误码不带。 */
  detail: string | null;
  /** 应当挂在哪个表单字段下；`null` 表示显示在表单底部。 */
  field: ErrorField | null;
}

const KNOWN: Readonly<Record<string, { message: string; field?: ErrorField; withDetail?: boolean }>> = {
  duplicate_name: { message: "已有同名的模型配置，换一个名称", field: "displayName" },
  model_base_url_invalid: {
    message: "Base URL 无法识别，请检查地址是否填对（例如 https://api.example.com/v1）",
    field: "baseUrl",
  },
  model_base_url_insecure: { message: "Base URL 必须使用 https（本机地址除外）", field: "baseUrl" },
  model_base_url_private_network: { message: "不能使用内网地址作为 Base URL", field: "baseUrl" },
  validation_failed: { message: "填写的内容没有通过校验", withDetail: true },
  not_found: { message: "这条模型配置不存在，或你没有权限操作它" },
  forbidden: { message: "你没有权限执行这个操作" },
  quota_exceeded: { message: "本校平台模型额度已用尽，请联系学校管理员或平台运营" },
  model_key_missing: { message: "这条配置还没有可用的 API Key，请编辑后填写" },
  model_not_configured: { message: "还没有可用的模型配置" },
  model_profile_disabled: { message: "这条模型配置已停用，启用后再试" },
};

export function describeApiError(error: unknown): DescribedError {
  if (!(error instanceof ApiError)) {
    return { code: null, message: "请求没有完成，请检查网络后重试", detail: null, field: null };
  }
  const known = KNOWN[error.code];
  if (!known) {
    return { code: error.code, message: `操作失败（${error.code}）`, detail: error.detail || null, field: null };
  }
  return {
    code: error.code,
    message: known.message,
    detail: known.withDetail && error.detail ? error.detail : null,
    field: known.field ?? null,
  };
}

export function describedErrorText(described: DescribedError): string {
  return described.detail ? `${described.message}：${described.detail}` : described.message;
}

export type DiscoveryWarningCode = NonNullable<DiscoverModelsResult["warningCode"]>;

const WARNINGS: Readonly<Record<DiscoveryWarningCode, string>> = {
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
  if (code && code in WARNINGS) return WARNINGS[code as DiscoveryWarningCode];
  return "没能从服务商拉到模型列表";
}
