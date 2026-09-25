/**
 * `/files/upload-url` 预签名上传票据（docs/plan/10 §2.3 第 4 步）。
 *
 * `requestUploadTicket` 是**普通异步函数，不是可缓存查询**——票据一次性、有 TTL，
 * 放进 Query 缓存只会拿到过期票据。它走 `apiFetchJson`（带鉴权、带 `/api` 前缀）。
 *
 * `submitToTicket` 是它的配套：拿到票据后把 `FormData` **直传** 到票据里的绝对 URL
 * （MinIO），不经过 `apiFetch`。这里是全前端唯一一处合法绕过 `apiFetch` 的地方，原因：
 *   1. `ticket.url` 是 MinIO 的绝对地址（`S3_PUBLIC_ENDPOINT/{bucket}`），`apiFetch` 会
 *      画蛇添足地加上 `/api` 前缀，打到一个不存在的路径；
 *   2. 预签名 POST 的形状由票据的 `fields`（策略签名、key、Content-Type 等）决定，额外
 *      带 `Authorization`/`X-Tenant-Id` 头会破坏 SigV4 的 equals 条件（租户归属的证据
 *      签在 `x-amz-meta-tenant-id` 字段里，不是请求头）；
 *   3. 服务端限体积靠的是预签名 POST 策略，不是 PUT（见后端 storage 层说明）。
 *
 * 失败时 MinIO 返回的是 S3 XML 错误体，不是后端的 RFC7807 信封，因此这里构造一个普通的
 * `ApiError`（code `upload_failed`），调用方按 `.code` 分支即可。
 */
import { ApiError } from "../errors";
import { apiFetchJson, jsonRequest } from "../http";
import type { components } from "../generated/schema";

export type UploadTicket = components["schemas"]["UploadTicket"];
export type UploadTicketRequest = components["schemas"]["UploadTicketRequest"];

export async function requestUploadTicket(request: UploadTicketRequest): Promise<UploadTicket> {
  return apiFetchJson<UploadTicket>("/files/upload-url", jsonRequest(request));
}

/**
 * 把文件作为 multipart `file` 字段连同票据的 `fields` 一起 POST 到 `ticket.url`。
 * 字段名 `file` 是 S3 预签名 POST 的固定约定（策略不点名它）。
 */
export async function submitToTicket(
  ticket: UploadTicket,
  file: Blob,
  fileName?: string,
): Promise<void> {
  const formData = new FormData();
  for (const [name, value] of Object.entries(ticket.fields)) {
    formData.append(name, value);
  }
  formData.append("file", file, fileName ?? ticket.key);

  const response = await fetch(ticket.url, { method: ticket.method, body: formData });
  if (!response.ok) {
    throw new ApiError(
      "upload_failed",
      response.status,
      `上传失败（HTTP ${response.status}）`,
      { url: ticket.url, key: ticket.key },
    );
  }
}
