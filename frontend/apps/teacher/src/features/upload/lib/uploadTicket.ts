/**
 * 上传票据的**用途专属调用点**——docs/rebuild/10 §2.3 第 4 步 / 08b §4.3。
 *
 * `requestUploadTicket` / `submitToTicket` 的实现不在本文件，也不会在本文件重写一份：
 * 它们是 `@jianti/api-client` 的 `queries/files.ts`（Task 9 落地）里**全前端唯一一处
 * 合法绕过 `apiFetch` 的地方**，理由（预签名 POST 的 SigV4 equals 条件、MinIO 绝对地址、
 * 服务端限体积靠 POST 策略）逐条写在那里。这里只做一件事：把三种用途（原卷 / 页图 /
 * XObject 位图）各自正确的 `purpose`/`contentType`/`size`/`sha256`/`pageNumber` 拼成
 * 票据请求，调用方（T12 的上传编排）不需要自己记这些参数。
 *
 * 三种用途的 key 模板由后端 `storage_keys.py` 决定，前端**不构造 key**（`ticket.key` 是
 * 服务端签发的权威值）——唯一需要在前端复刻的是 XObject 的 `{sha256}.{ext}` 文件名后缀，
 * 因为 `submitToTicket` 的 multipart `file` 字段要带一个文件名（见下 `xobjectKey`）。
 */

import {
  requestUploadTicket,
  submitToTicket,
  type UploadTicket,
  type UploadTicketRequest,
} from "@jianti/api-client";

import { sha256Hex } from "./checksum";

/** 原卷恒为 PDF（后端 `LIMITS[Purpose.ORIGINAL]` 只接受 `application/pdf`）。 */
export const ORIGINAL_CONTENT_TYPE = "application/pdf";

/** 页图与 XObject 位图允许的内容类型（`storage_keys.LIMITS` 的 page/xobject 两档一致）。 */
export type ImageContentType = "image/jpeg" | "image/png";

const EXTENSION_BY_CONTENT_TYPE: Record<ImageContentType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
};

export function extensionForContentType(contentType: ImageContentType): string {
  return EXTENSION_BY_CONTENT_TYPE[contentType];
}

/**
 * XObject 位图的存储 key——逐字对照后端
 * `jianti_domains.storage_keys.xobject_key(document_id, sha256, extension)`：
 *
 * ```python
 * def xobject_key(document_id: UUID, sha256: str, extension: str) -> str:
 *     return f"documents/{document_id}/xobjects/{sha256}.{extension}"
 * ```
 *
 * 前端只拿它当 multipart 的文件名（MinIO 的 key 由票据字段决定，不是这里的返回值）；
 * 但保持与后端模板逐字一致，测试才能断言"内容寻址"这条约定没有跑偏。
 */
export function xobjectKey(documentId: string, sha256: string, extension: string): string {
  return `documents/${documentId}/xobjects/${sha256}.${extension}`;
}

export interface OriginalTicketParams {
  documentId: string;
  sha256: string;
  size: number;
}

export async function requestOriginalTicket(params: OriginalTicketParams): Promise<UploadTicket> {
  const body: UploadTicketRequest = {
    purpose: "original",
    documentId: params.documentId,
    contentType: ORIGINAL_CONTENT_TYPE,
    size: params.size,
    sha256: params.sha256,
  };
  return requestUploadTicket(body);
}

export interface PageTicketParams {
  documentId: string;
  pageNumber: number;
  sha256: string;
  size: number;
  contentType?: ImageContentType;
}

export async function requestPageTicket(params: PageTicketParams): Promise<UploadTicket> {
  const body: UploadTicketRequest = {
    purpose: "page",
    documentId: params.documentId,
    pageNumber: params.pageNumber,
    contentType: params.contentType ?? "image/jpeg",
    size: params.size,
    sha256: params.sha256,
  };
  return requestUploadTicket(body);
}

export interface XobjectTicketParams {
  documentId: string;
  sha256: string;
  size: number;
  contentType: ImageContentType;
}

export async function requestXobjectTicket(params: XobjectTicketParams): Promise<UploadTicket> {
  const body: UploadTicketRequest = {
    purpose: "xobject",
    documentId: params.documentId,
    // XObject 没有页码语义（同一张位图可被多题引用，见 08b §4.3 的引用计数说明），
    // 因此不传 pageNumber——后端也只用 document_id 定位归属。
    contentType: params.contentType,
    size: params.size,
    sha256: params.sha256,
  };
  return requestUploadTicket(body);
}

/** 原卷：请求 `original` 票据 → multipart 直传。`sha256` 由调用方在 `POST /documents` 时
 * 一并提交（docs/rebuild/10 §1.3 第 3 步），这里复用同一个值，不重复算一遍。 */
export async function uploadOriginal(
  documentId: string,
  file: Blob,
  sha256: string,
): Promise<UploadTicket> {
  const ticket = await requestOriginalTicket({ documentId, sha256, size: file.size });
  await submitToTicket(ticket, file);
  return ticket;
}

export interface UploadedPage {
  ticket: UploadTicket;
  sha256: string;
  size: number;
}

/**
 * 页图：算这一页 JPEG 自己的 SHA-256（存储 key 里嵌着它，票据必须带着）→ 请求 `page`
 * 票据 → 直传。返回校验和与大小，让紧随其后的 `POST /documents/{id}/pages` 确认请求
 * （`ConfirmPageUploadRequest.checksum`）不用再算一遍。
 */
export async function uploadPageImage(
  documentId: string,
  pageNumber: number,
  blob: Blob,
  contentType: ImageContentType = "image/jpeg",
): Promise<UploadedPage> {
  const sha256 = await sha256Hex(blob);
  const size = blob.size;
  const ticket = await requestPageTicket({ documentId, pageNumber, sha256, size, contentType });
  await submitToTicket(ticket, blob, `${pageNumber}${contentType === "image/png" ? ".png" : ".jpg"}`);
  return { ticket, sha256, size };
}

export interface XobjectImage {
  sha256: string;
  contentType: ImageContentType;
  size: number;
  blob: Blob;
}

/** XObject 位图：内容寻址直传（08b §4.3）——`sha256` 由 `buildPageArtifacts` 编码时算好，
 * 与 `blob` 的字节一一对应；同一张图被多题引用时只会存一份。 */
export async function uploadXobjectImage(
  documentId: string,
  image: XobjectImage,
): Promise<UploadTicket> {
  const ticket = await requestXobjectTicket({
    documentId,
    sha256: image.sha256,
    size: image.size,
    contentType: image.contentType,
  });
  const extension = extensionForContentType(image.contentType);
  await submitToTicket(ticket, image.blob, `${image.sha256}.${extension}`);
  return ticket;
}
