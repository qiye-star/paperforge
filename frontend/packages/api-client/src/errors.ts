/**
 * 后端 RFC7807 信封的前端镜像（`backend/packages/jianti-api/src/jianti_api/errors.py`
 * 的 `build_problem_body`：`type/title/status/code/detail/instance/requestId/retryable/extra`）。
 *
 * **业务代码只准判断 `.code`，禁止匹配 `.detail` 文案**——`detail` 是给人看的中文，会变、会本地化，
 * 旧系统用中文错误消息做正则来决定处理逻辑是明确要消灭的技术债（见 backend/CLAUDE.md 全局硬规则）。
 *
 * ```ts
 * if (err.code === "review_not_ready") showMissingPages(err.extra.missingPageNumbers);  // 对
 * if (err.message.includes("缺少")) { / * ... * / }                                      // 错
 * ```
 */
export class ApiError extends Error {
  constructor(
    /** 稳定的机器可读标识，如 `"not_found"`/`"not_implemented"`（业务代码只认这个）。 */
    readonly code: string,
    readonly status: number,
    /** 中文，给人看，不参与任何分支判断。 */
    readonly detail: string,
    readonly extra: Record<string, unknown>,
    readonly requestId?: string,
    /** 后端认为这次失败是否值得重试（`jianti_core.errors.JiantiError.retryable`）。 */
    readonly retryable: boolean = false,
  ) {
    super(detail);
    this.name = "ApiError";
  }
}

interface ProblemBody {
  code?: unknown;
  detail?: unknown;
  requestId?: unknown;
  retryable?: unknown;
  extra?: unknown;
}

/** 尝试把一个非 2xx `Response` 解析成 `ApiError`；解析失败（非 JSON 错误体）时返回 `null`。 */
export async function parseApiError(response: Response): Promise<ApiError | null> {
  let body: ProblemBody;
  try {
    body = (await response.json()) as ProblemBody;
  } catch {
    return null;
  }
  if (typeof body.code !== "string") return null;
  return new ApiError(
    body.code,
    response.status,
    typeof body.detail === "string" ? body.detail : "请求失败",
    typeof body.extra === "object" && body.extra !== null ? (body.extra as Record<string, unknown>) : {},
    typeof body.requestId === "string" ? body.requestId : undefined,
    body.retryable === true,
  );
}
