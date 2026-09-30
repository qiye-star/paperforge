/**
 * 平台租户 / 用户查询层的请求形状 + 失效行为（14 Wave B / FB1）。只测纯异步函数与独立的失效函数，
 * `fetch` 用 stub，失效调用用真 `QueryClient` + `vi.spyOn`（照 `classes.test.ts` 的约定）。
 */
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { qk } from "./keys";
import {
  createPlatformTenant,
  disablePlatformTenant,
  enablePlatformTenant,
  fetchPlatformTenant,
  fetchPlatformTenants,
  invalidatePlatformTenants,
  platformQueryString,
  restorePlatformTenant,
  softDeletePlatformTenant,
  updatePlatformTenant,
} from "./platformTenants";
import { disablePlatformUser, enablePlatformUser, fetchPlatformUsers, invalidatePlatformUsers } from "./platformUsers";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown, status = 200) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(responseBody), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const TENANT = {
  id: "t-1",
  name: "实验中学",
  kind: "school",
  status: "active",
  createdAt: "2026-09-01T00:00:00Z",
  deletedAt: null,
  userCount: 3,
  questionCount: 10,
  paperCount: 2,
  monthUsageCostCny: null,
};

describe("platformQueryString", () => {
  it("skips empty values but keeps false and 0", () => {
    expect(platformQueryString({ q: "", status: null, kind: undefined, includeDeleted: false, page: 1 })).toBe(
      "includeDeleted=false&page=1",
    );
  });
});

describe("platform tenants requests", () => {
  it("lists with filters in the query string", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 2, pageSize: 20, total: 0, pageCount: 0 } });
    await fetchPlatformTenants({ page: 2, pageSize: 20, q: "实验", status: "disabled", kind: "school", includeDeleted: true });
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname.endsWith("/platform/tenants")).toBe(true);
    expect(url.searchParams.get("q")).toBe("实验");
    expect(url.searchParams.get("status")).toBe("disabled");
    expect(url.searchParams.get("kind")).toBe("school");
    expect(url.searchParams.get("includeDeleted")).toBe("true");
    expect(url.searchParams.get("page")).toBe("2");
    expect(calls[0]!.init.method ?? "GET").toBe("GET");
  });

  it("gets one tenant with an encoded id", async () => {
    const calls = stubFetch(TENANT);
    await fetchPlatformTenant("a/b");
    expect(calls[0]!.url).toContain("/platform/tenants/a%2Fb");
  });

  it("creates with POST and returns the one-time password from the response", async () => {
    const calls = stubFetch({ tenant: TENANT, invitation: { id: "i", email: "a@b.cn", role: "school_admin", status: "pending", expiresAt: "x" }, initialPassword: "pw-123" }, 201);
    const result = await createPlatformTenant({ kind: "school", name: "实验中学", adminEmail: "a@b.cn" });
    expect(calls[0]!.url).toContain("/platform/tenants");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ kind: "school", name: "实验中学", adminEmail: "a@b.cn" });
    expect(result.initialPassword).toBe("pw-123");
  });

  it("uses the right method and path for each lifecycle action", async () => {
    const calls = stubFetch(TENANT);
    await updatePlatformTenant("t-1", { name: "新名" });
    await disablePlatformTenant("t-1");
    await enablePlatformTenant("t-1");
    await softDeletePlatformTenant("t-1", { confirmName: "实验中学" });
    await restorePlatformTenant("t-1");
    expect(calls.map((c) => `${c.init.method} ${new URL(c.url, "http://x").pathname.replace(/^.*\/platform/, "/platform")}`)).toEqual([
      "PATCH /platform/tenants/t-1",
      "POST /platform/tenants/t-1/disable",
      "POST /platform/tenants/t-1/enable",
      "POST /platform/tenants/t-1/soft-delete",
      "POST /platform/tenants/t-1/restore",
    ]);
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ confirmName: "实验中学" });
    expect(calls[1]!.init.body).toBeUndefined();
  });

  it("invalidates tenants and users prefixes after a tenant write", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    invalidatePlatformTenants(queryClient);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["platform", "tenants"] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ["platform", "users"] });
  });

  it("keys sit under the invalidation prefixes", () => {
    expect(qk.platformTenants({ q: "a" }).slice(0, 2)).toEqual(["platform", "tenants"]);
    expect(qk.platformTenant("t").slice(0, 2)).toEqual(["platform", "tenants"]);
    expect(qk.platformUsers({}).slice(0, 2)).toEqual(["platform", "users"]);
  });
});

describe("platform users requests", () => {
  it("lists with q / tenantId / pool / status", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } });
    await fetchPlatformUsers({ q: "li", tenantId: "t-1", pool: "biz", status: "disabled" });
    const url = new URL(calls[0]!.url, "http://x");
    expect(url.pathname.endsWith("/platform/users")).toBe(true);
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "li", tenantId: "t-1", pool: "biz", status: "disabled" });
  });

  it("posts disable / enable", async () => {
    const calls = stubFetch({ id: "u-1", status: "disabled", casdoorSynced: false });
    const result = await disablePlatformUser("u-1");
    await enablePlatformUser("u-1");
    expect(calls[0]!.url).toContain("/platform/users/u-1/disable");
    expect(calls[1]!.url).toContain("/platform/users/u-1/enable");
    expect(calls.every((c) => c.init.method === "POST")).toBe(true);
    expect(result.casdoorSynced).toBe(false);
  });

  it("invalidates the users prefix", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    invalidatePlatformUsers(queryClient);
    expect(spy).toHaveBeenCalledWith({ queryKey: ["platform", "users"] });
  });
});
