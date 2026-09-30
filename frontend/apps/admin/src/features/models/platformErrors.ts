/**
 * 运营端模型池的 `ApiError.code` → 中文提示。只按 `code` 分支；`detail` 只在兜底分支里原样展示给人看
 * （frontend/CLAUDE.md）。平台池不涉及教师端的额度/角色类错误码。
 */
import { ApiError } from "@jianti/api-client";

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
  duplicate_name: { message: "平台池里已有同名的配置，换一个名称", field: "displayName" },
  model_base_url_invalid: {
    message: "Base URL 无法识别，请检查地址是否填对（例如 https://api.example.com/v1）",
    field: "baseUrl",
  },
  model_base_url_insecure: { message: "Base URL 必须使用 https（本机地址除外）", field: "baseUrl" },
  model_base_url_private_network: { message: "不能使用内网地址作为 Base URL", field: "baseUrl" },
  validation_failed: { message: "填写的内容没有通过校验", withDetail: true },
  not_found: { message: "这条模型配置不存在，可能已被删除，请刷新页面" },
  forbidden: { message: "你没有权限执行这个操作" },
  model_key_missing: { message: "这条配置还没有可用的 API Key，请编辑后填写" },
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
