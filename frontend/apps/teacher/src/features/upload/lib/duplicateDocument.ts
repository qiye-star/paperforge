/**
 * 导入查重的两道 409（docs/rebuild/10f §二、§三）：从 `ApiError.extra` 取出"已有的那份文档"，
 * 再拼成任务行 / 答案卷弹窗里的说明文字。纯函数、零 IO、零 React。
 *
 * | code | 在哪一步 | extra（camelCase） |
 * |---|---|---|
 * | `duplicate_document_name` | `POST /documents`（不建行） | `existing*` 四项 + `sameNameCount` |
 * | `duplicate_document_content` | `POST /documents/{id}/queue`（文档保持 `uploading`） | `existing*` 四项 + `matchedPages` / `comparedPages` |
 *
 * **只认 `code`**，`extra` 里缺了哪一项就当 `null`（说明文字跳过那一段）——不去 `detail` 里抠信息
 * （frontend/CLAUDE.md 硬规则 2）。判定同样是鸭子类型、不 `instanceof ApiError`，理由同
 * `runFilePipeline.ts::isPageContentLocked`：流水线对注入的 deps 不做类身份假设。
 */
import type { components } from "@jianti/api-client";

type DocumentStatus = components["schemas"]["DocumentStatus"];

export const DUPLICATE_DOCUMENT_NAME = "duplicate_document_name";
export const DUPLICATE_DOCUMENT_CONTENT = "duplicate_document_content";

/** 已有的那份文档——四项都可能缺（`extra` 畸形时），缺的在说明文字里整段略过。 */
export interface ExistingDocumentRef {
  documentId: string | null;
  name: string | null;
  status: DocumentStatus | null;
  /** 服务端原样的 ISO 8601 字符串；格式化见 `formatUploadTime`。 */
  createdAt: string | null;
}

export interface DuplicateNameInfo {
  kind: "name";
  existing: ExistingDocumentRef;
  /** 同名的非 `failed` 文档份数。 */
  sameNameCount: number | null;
}

export interface DuplicateContentInfo {
  kind: "content";
  existing: ExistingDocumentRef;
  matchedPages: number | null;
  comparedPages: number | null;
}

export type DuplicateInfo = DuplicateNameInfo | DuplicateContentInfo;

// ── 从异常里取 ───────────────────────────────────────────────

const DOCUMENT_STATUSES: readonly DocumentStatus[] = [
  "uploading",
  "extracting",
  "reviewing",
  "complete",
  "failed",
];

function errorCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function extraOf(error: unknown): Record<string, unknown> {
  if (typeof error !== "object" || error === null) return {};
  const extra = (error as { extra?: unknown }).extra;
  return typeof extra === "object" && extra !== null ? (extra as Record<string, unknown>) : {};
}

function stringField(extra: Record<string, unknown>, key: string): string | null {
  const value = extra[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function countField(extra: Record<string, unknown>, key: string): number | null {
  const value = extra[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function statusField(extra: Record<string, unknown>, key: string): DocumentStatus | null {
  const value = extra[key];
  return DOCUMENT_STATUSES.find((status) => status === value) ?? null;
}

function existingFrom(extra: Record<string, unknown>): ExistingDocumentRef {
  return {
    documentId: stringField(extra, "existingDocumentId"),
    name: stringField(extra, "existingName"),
    status: statusField(extra, "existingStatus"),
    createdAt: stringField(extra, "existingCreatedAt"),
  };
}

/** 注册时的 409 `duplicate_document_name` → 同名信息；别的异常一律 `null`（交给普通失败分支）。 */
export function duplicateNameFromError(error: unknown): DuplicateNameInfo | null {
  if (errorCodeOf(error) !== DUPLICATE_DOCUMENT_NAME) return null;
  const extra = extraOf(error);
  return { kind: "name", existing: existingFrom(extra), sameNameCount: countField(extra, "sameNameCount") };
}

/** 入队时的 409 `duplicate_document_content` → 同内容信息；别的异常一律 `null`。 */
export function duplicateContentFromError(error: unknown): DuplicateContentInfo | null {
  if (errorCodeOf(error) !== DUPLICATE_DOCUMENT_CONTENT) return null;
  const extra = extraOf(error);
  return {
    kind: "content",
    existing: existingFrom(extra),
    matchedPages: countField(extra, "matchedPages"),
    comparedPages: countField(extra, "comparedPages"),
  };
}

// ── 时间与状态词 ─────────────────────────────────────────────

/** 末尾的时区后缀：`Z` / `+08:00` / `+0800` / `+08`。 */
const ZONE_SUFFIX = /(?:z|[+-]\d{2}(?::?\d{2})?)$/i;

/**
 * 解析服务端的 ISO 8601 时间。**没有时区后缀的按 UTC 解释**（服务端存的是 UTC，`isoformat()` 对
 * naive datetime 不带后缀）；日期与时间之间的空格当 `T`；小数秒截到毫秒（Python 给的是微秒，
 * 超过 3 位不在 ECMAScript 日期格式里）。解析不了返回 `null`。
 */
export function parseServerTime(value: string): Date | null {
  let text = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) (?=\d)/, "$1T");
  if (!text) return null;
  text = text.replace(/(\.\d{3})\d+/, "$1");
  const timeIndex = text.indexOf("T");
  if (timeIndex >= 0 && !ZONE_SUFFIX.test(text.slice(timeIndex + 1))) text = `${text}Z`;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 「M月D日 HH:mm」，本机时区。解析不了返回 `null`（说明文字略过时间那一段）。 */
export function formatUploadTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = parseServerTime(value);
  if (!date) return null;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * 已有文档的状态词。`uploading` 在同名说明里走「上次没有传完」那一句，这里的词只是兜底；
 * `failed` 两道查重都不会返回（同名排除 `failed`，同内容只比已入队的），同样只是让映射完整。
 */
const EXISTING_STATUS_WORDS: Record<DocumentStatus, string> = {
  complete: "已入库",
  reviewing: "待审核",
  extracting: "识别中",
  uploading: "未传完",
  failed: "识别失败",
};

export function existingStatusWord(status: DocumentStatus | null | undefined): string | null {
  return status ? EXISTING_STATUS_WORDS[status] : null;
}

// ── 说明文字（docs/rebuild/10f §2.3 的表） ─────────────────────

/**
 * 同名：`《2021答案.pdf》9月27日 11:57 上传，已入库；同名共 3 份`；
 * 已有那份还是 `uploading`：`同名文档上次没有传完（9月26日 17:45）`。
 */
export function duplicateNameDetail(info: DuplicateNameInfo): string {
  const { existing } = info;
  const time = formatUploadTime(existing.createdAt);
  if (existing.status === "uploading") {
    return time ? `同名文档上次没有传完（${time}）` : "同名文档上次没有传完";
  }
  const who = existing.name ? `《${existing.name}》` : "同名文档";
  const when = time ? `${time} 上传` : "此前已上传";
  const word = existingStatusWord(existing.status);
  const status = word ? `，${word}` : "";
  const count = info.sameNameCount ? `；同名共 ${info.sameNameCount} 份` : "";
  return `${who}${when}${status}${count}`;
}

/** 同内容：`与《2021答案.pdf》（9月27日 10:49 上传，已入库）相同：20/20 页一致`。 */
export function duplicateContentDetail(info: DuplicateContentInfo): string {
  const { existing } = info;
  const time = formatUploadTime(existing.createdAt);
  const who = existing.name ? `《${existing.name}》` : "已有文档";
  const inner = [time ? `${time} 上传` : null, existingStatusWord(existing.status)].filter(
    (part): part is string => Boolean(part),
  );
  const aside = inner.length > 0 ? `（${inner.join("，")}）` : "";
  const pages =
    info.matchedPages !== null && info.comparedPages !== null
      ? `：${info.matchedPages}/${info.comparedPages} 页一致`
      : "";
  return `与${who}${aside}相同${pages}`;
}
