/** 14-FC2：名册导入的 multipart 请求形状、不手设 Content-Type、真实导入不重试；任教教师 PUT 与成员翻页。 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { ApiError } from "../errors";
import { importClassRoster, ROSTER_MAX_BYTES } from "./rosterImport";
import { fetchSchoolTeacherOptions, replaceClassTeachers } from "./schoolClassTeachers";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(handler: (call: FetchCall, index: number) => Response) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call = { url, init };
      calls.push(call);
      return handler(call, calls.length - 1);
    }),
  );
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

describe("importClassRoster", () => {
  it("multipart：file / mode / dryRun 三个字段，不设 Content-Type，POST 到班级路径", async () => {
    const calls = stubFetch(() => json({ ok: true }));
    const file = new File(["学号,姓名\n1,甲\n"], "名册.csv", { type: "text/csv" });
    await importClassRoster({ classId: "c 1", file, mode: "account", dryRun: true });
    const { url, init } = calls[0]!;
    expect(url).toBe("/api/classes/c%201/roster/import");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect((form.get("file") as File).name).toBe("名册.csv");
    expect(form.get("mode")).toBe("account");
    expect(form.get("dryRun")).toBe("true");
    expect(new Headers(init.headers).has("Content-Type")).toBe(false);
  });

  it("真实导入不自动重试（可重试的 503 也只发一次）；预览会重试", async () => {
    const problem = (retryable: boolean) =>
      json({ code: "casdoor_admin_unavailable", detail: "x", status: 503, retryable }, 503);
    const real = stubFetch(() => problem(true));
    await expect(
      importClassRoster({ classId: "c", file: new Blob(["a"]), mode: "account", dryRun: false }),
    ).rejects.toMatchObject({ code: "casdoor_admin_unavailable" });
    expect(real).toHaveLength(1);

    vi.useFakeTimers();
    try {
      const calls = stubFetch((_call, index) => (index === 0 ? problem(true) : json({ valid: true })));
      const pending = importClassRoster({ classId: "c", file: new Blob(["a"]), mode: "roster", dryRun: true });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ valid: true });
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("上限常量是 2MB", () => {
    expect(ROSTER_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it("错误信封解析成 ApiError（roster_invalid 带 extra.errors）", async () => {
    stubFetch(() => json({ code: "roster_invalid", detail: "x", extra: { errors: [{ line: 3 }] } }, 422));
    const err = await importClassRoster({ classId: "c", file: new Blob(["a"]), mode: "roster", dryRun: false }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).extra.errors).toEqual([{ line: 3 }]);
  });
});

describe("school class teachers", () => {
  it("replaceClassTeachers：PUT JSON 到 /school/classes/{id}/teachers", async () => {
    const calls = stubFetch(() => json({ classId: "c1", headTeacherId: null, teachers: [] }));
    await replaceClassTeachers("c1", { headTeacherId: "u1", teachers: [{ userId: "u1", role: "lead" }] });
    expect(calls[0]!.url).toBe("/api/school/classes/c1/teachers");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ headTeacherId: "u1", teachers: [{ userId: "u1", role: "lead" }] });
  });

  it("fetchSchoolTeacherOptions：按 pageCount 翻页并合并", async () => {
    const calls = stubFetch((call) => {
      const page = Number(new URL(call.url, "http://x").searchParams.get("page"));
      return json({
        items: [{ userId: `u${page}` }],
        pagination: { page, pageCount: 2, pageSize: 100, total: 2 },
      });
    });
    const all = await fetchSchoolTeacherOptions();
    expect(all.map((m) => m.userId)).toEqual(["u1", "u2"]);
    expect(calls[0]!.url).toContain("role=teacher");
    expect(calls).toHaveLength(2);
  });
});
