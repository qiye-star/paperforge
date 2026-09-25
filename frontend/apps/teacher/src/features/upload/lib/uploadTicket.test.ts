/**
 * 三个用途的票据调用点契约——docs/rebuild/10 §2.3 第 4 步。
 *
 * 这些测试断言的是**本模块拼出来的 `UploadTicketRequest`**（`purpose`/`contentType`/
 * `size`/`sha256`/`pageNumber` 五项）。`requestUploadTicket`/`submitToTicket` 本身由
 * `@jianti/api-client` 的 `queries/files.ts` 负责，已在 `apps/teacher/src/queries.test.ts`
 * 里测过——这里不重复测它，只测"我们传对了参数"。没有 jsdom：mock 全局 `fetch`，
 * 写法照 `queries.test.ts` / `api-client/src/http.test.ts`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UploadTicket } from "@jianti/api-client";

import {
  extensionForContentType,
  ORIGINAL_CONTENT_TYPE,
  requestOriginalTicket,
  requestPageTicket,
  requestXobjectTicket,
  uploadPageImage,
  uploadXobjectImage,
  xobjectKey,
} from "./uploadTicket";

/** `sha256("abc")`——FIPS 180-4 示例向量，见 `checksum.test.ts`。 */
const SHA256_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

const TICKET: UploadTicket = {
  url: "https://minio.test/jianti-pages",
  fields: { key: "documents/doc-1/pages/1.jpg", policy: "p" },
  key: "documents/doc-1/pages/1.jpg",
  maxBytes: 1024,
  method: "POST",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function callAt(fetchMock: ReturnType<typeof vi.fn>, index: number): [string, RequestInit] {
  return fetchMock.mock.calls[index] as unknown as [string, RequestInit];
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, index: number): Record<string, unknown> {
  const [, init] = callAt(fetchMock, index);
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("票据请求参数", () => {
  it("原卷：purpose=original + application/pdf + checksum/大小原样透传", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    await requestOriginalTicket({ documentId: "doc-1", sha256: "a".repeat(64), size: 2048 });

    const [url] = callAt(fetchMock, 0);
    expect(url).toBe("/api/files/upload-url");
    expect(requestBody(fetchMock, 0)).toEqual({
      purpose: "original",
      documentId: "doc-1",
      contentType: ORIGINAL_CONTENT_TYPE,
      size: 2048,
      sha256: "a".repeat(64),
    });
  });

  it("页图：purpose=page + pageNumber + image/jpeg（默认）", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    await requestPageTicket({ documentId: "doc-1", pageNumber: 7, sha256: "b".repeat(64), size: 123 });

    expect(requestBody(fetchMock, 0)).toEqual({
      purpose: "page",
      documentId: "doc-1",
      pageNumber: 7,
      contentType: "image/jpeg",
      size: 123,
      sha256: "b".repeat(64),
    });
  });

  it("XObject：purpose=xobject + 内容类型 + checksum（不带 pageNumber）", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    await requestXobjectTicket({
      documentId: "doc-1",
      sha256: "c".repeat(64),
      size: 55,
      contentType: "image/png",
    });

    expect(requestBody(fetchMock, 0)).toEqual({
      purpose: "xobject",
      documentId: "doc-1",
      contentType: "image/png",
      size: 55,
      sha256: "c".repeat(64),
    });
  });
});

describe("xobjectKey", () => {
  it("逐字对照后端 storage_keys.xobject_key 的模板", () => {
    expect(xobjectKey("doc-1", SHA256_ABC, "jpg")).toBe(
      `documents/doc-1/xobjects/${SHA256_ABC}.jpg`,
    );
  });

  it("内容类型到扩展名的映射与后端 LIMITS 的 page/xobject 两档一致", () => {
    expect(extensionForContentType("image/jpeg")).toBe("jpg");
    expect(extensionForContentType("image/png")).toBe("png");
  });
});

describe("上传执行器（请求票据 → multipart 直传）", () => {
  it("uploadPageImage 用页图自己的 SHA-256 与大小申请票据，并把 blob 传到 MinIO", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    const blob = new Blob(["abc"], { type: "image/jpeg" });
    const result = await uploadPageImage("doc-1", 3, blob);

    // 第一次 fetch 是票据请求，第二次是直传 MinIO（绝对 URL，不套 /api）。
    const [ticketUrl] = callAt(fetchMock, 0);
    expect(ticketUrl).toBe("/api/files/upload-url");
    expect(requestBody(fetchMock, 0)).toMatchObject({
      purpose: "page",
      pageNumber: 3,
      sha256: SHA256_ABC,
      size: blob.size,
    });

    const [uploadUrl, uploadInit] = callAt(fetchMock, 1);
    expect(uploadUrl).toBe(TICKET.url);
    expect(uploadInit.method).toBe("POST");
    const form = uploadInit.body as FormData;
    expect(form.get("key")).toBe(TICKET.fields.key);
    expect((form.get("file") as File).name).toBe("3.jpg");

    // 返回值与票据请求里用的是同一个校验和——确认页面的 POST /pages 不必重算。
    expect(result).toEqual({ ticket: TICKET, sha256: SHA256_ABC, size: blob.size });
  });

  it("uploadXobjectImage 用内容寻址文件名（{sha256}.{ext}）直传", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    const blob = new Blob(["png"], { type: "image/png" });
    await uploadXobjectImage("doc-1", {
      sha256: "d".repeat(64),
      contentType: "image/png",
      size: blob.size,
      blob,
    });

    expect(requestBody(fetchMock, 0)).toMatchObject({ purpose: "xobject", contentType: "image/png" });
    const [, uploadInit] = callAt(fetchMock, 1);
    const form = uploadInit.body as FormData;
    expect((form.get("file") as File).name).toBe(`${"d".repeat(64)}.png`);
  });
});
