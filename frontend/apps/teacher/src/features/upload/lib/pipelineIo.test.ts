/**
 * `pipelineIo` 里两条**真实 HTTP** 接缝的契约测试。
 *
 * `runFilePipeline.test.ts` 把 deps 全部注入成假实现，覆盖不到这两个函数自己的请求形状；而
 * 它们是本任务唯一新增的真实网络调用，所以要单独钉住：
 *
 * 1. `confirmPageUpload` 打的是 `POST /api/documents/{id}/pages`，body 就是传进去的那个对象
 *    （T9 的 `queries/documents.ts` 没有这条，见该文件头部说明）。走 `apiFetchJson`，
 *    所以必须带 `/api` 前缀——**不是**裸 `fetch`。
 * 2. `uploadXobjectBitmap` 的 multipart 文件名必须是 `xobjectKey(...)` 的模板
 *    （`documents/{id}/xobjects/{sha256}.{ext}`，逐字对照后端 `storage_keys.xobject_key`），
 *    而不是就地拼 `${sha256}.${ext}`。
 *
 * 没有 jsdom：mock 全局 `fetch`，写法照 `uploadTicket.test.ts` / `queries.test.ts`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UploadTicket } from "@jianti/api-client";

import { confirmPageUpload, uploadXobjectBitmap } from "./pipelineIo";
import { xobjectKey } from "./uploadTicket";

const DOC_ID = "11111111-1111-1111-1111-111111111111";

const TICKET: UploadTicket = {
  url: "https://minio.test/jianti-pages",
  fields: { key: `documents/${DOC_ID}/xobjects/x.png`, policy: "p" },
  key: `documents/${DOC_ID}/xobjects/x.png`,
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

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("confirmPageUpload", () => {
  it("POST /api/documents/{id}/pages，body 原样透传（不补也不删字段）", async () => {
    const body = {
      key: `documents/${DOC_ID}/pages/3.jpg`,
      pageNumber: 3,
      contentType: "image/jpeg",
      width: 990,
      height: 1320,
      checksum: "a".repeat(64),
      textLayer: { text: "第 3 页" },
      imageHypotheses: { hints: ["第 3 页：2 张图片可能是同一组选项 A-B"] },
    };
    const result = { id: "page-3", pageNumber: 3, storageKey: body.key, width: 990, height: 1320 };
    const fetchMock = vi.fn(async () => jsonResponse(result));
    vi.stubGlobal("fetch", fetchMock);

    await expect(confirmPageUpload(DOC_ID, body)).resolves.toEqual(result);

    const [url, init] = callAt(fetchMock, 0);
    expect(url).toBe(`/api/documents/${DOC_ID}/pages`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(body);
  });
});

describe("uploadXobjectBitmap", () => {
  it("xobject 票据 + 内容寻址文件名（xobjectKey 的模板）直传 MinIO", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    const sha = "d".repeat(64);
    const blob = new Blob(["png"], { type: "image/png" });
    await uploadXobjectBitmap(DOC_ID, {
      sha256: sha,
      contentType: "image/png",
      size: blob.size,
      blob,
    });

    const [ticketUrl, ticketInit] = callAt(fetchMock, 0);
    expect(ticketUrl).toBe("/api/files/upload-url");
    expect(JSON.parse(ticketInit.body as string)).toEqual({
      purpose: "xobject",
      documentId: DOC_ID,
      contentType: "image/png",
      size: blob.size,
      sha256: sha,
    });

    const [uploadUrl, uploadInit] = callAt(fetchMock, 1);
    expect(uploadUrl).toBe(TICKET.url);
    expect(uploadInit.method).toBe("POST");
    const form = uploadInit.body as FormData;
    expect(form.get("key")).toBe(TICKET.fields.key);
    expect((form.get("file") as File).name).toBe(xobjectKey(DOC_ID, sha, "png"));
    expect((form.get("file") as File).name).toBe(`documents/${DOC_ID}/xobjects/${sha}.png`);
  });

  it("contentType 决定扩展名（jpeg → jpg）", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(TICKET));
    vi.stubGlobal("fetch", fetchMock);

    const sha = "e".repeat(64);
    const blob = new Blob(["jpeg"], { type: "image/jpeg" });
    await uploadXobjectBitmap(DOC_ID, {
      sha256: sha,
      contentType: "image/jpeg",
      size: blob.size,
      blob,
    });

    const [, uploadInit] = callAt(fetchMock, 1);
    const form = uploadInit.body as FormData;
    expect((form.get("file") as File).name).toBe(xobjectKey(DOC_ID, sha, "jpg"));
  });
});
