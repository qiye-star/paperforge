/** 校管教师管理 / 审计 / 概览查询层的请求形状与失效行为（14 Wave C / FC1）。 */
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/session", () => ({
  getAccessToken: vi.fn(() => null),
  getActiveTenantId: vi.fn(() => null),
  silentRefresh: vi.fn(async () => false),
}));

import { fetchPlatformAuditLogs, fetchSchoolAuditLogs } from "./audit";
import { qk } from "./keys";
import { fetchSchoolOverview } from "./schoolOverview";
import {
  createSchoolInvitation,
  disableSchoolMember,
  enableSchoolMember,
  fetchSchoolInvitations,
  fetchSchoolMembers,
  invalidateSchoolMembers,
  revokeSchoolInvitation,
} from "./schoolMembers";

function stubFetch(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return status === 204
        ? new Response(null, { status })
        : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("school members requests", () => {
  it("lists members and invitations with filters", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } });
    await fetchSchoolMembers({ page: 1, role: "teacher", status: "disabled", q: "李" });
    await fetchSchoolInvitations({ status: "pending" });
    const first = new URL(calls[0]!.url, "http://x");
    expect(first.pathname.endsWith("/school/members")).toBe(true);
    expect(first.searchParams.get("role")).toBe("teacher");
    expect(first.searchParams.get("status")).toBe("disabled");
    expect(new URL(calls[1]!.url, "http://x").searchParams.get("status")).toBe("pending");
  });

  it("creates an invitation with a JSON body, revokes with DELETE (204), toggles members with POST", async () => {
    let calls = stubFetch({ invitation: {}, initialPassword: "Pw-1", loginUrl: "https://x/" }, 201);
    await createSchoolInvitation({ email: "a@x.cn", role: "school_admin" });
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "a@x.cn", role: "school_admin" });

    calls = stubFetch(null, 204);
    await expect(revokeSchoolInvitation("i 1")).resolves.toBeUndefined();
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(calls[0]!.url).toContain("/school/invitations/i%201");

    calls = stubFetch({ userId: "u-1", status: "disabled" });
    await disableSchoolMember("u-1");
    await enableSchoolMember("u-1");
    expect(calls.map((call) => [call.init.method, new URL(call.url, "http://x").pathname.split("/school")[1]])).toEqual([
      ["POST", "/members/u-1/disable"],
      ["POST", "/members/u-1/enable"],
    ]);
  });

  it("invalidates the members, invitations and people prefixes and keys sit under them", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateSchoolMembers(client);
    expect(spy.mock.calls.map((call) => call[0]?.queryKey)).toEqual([
      ["school", "members"],
      ["school", "invitations"],
      ["school", "people"],
    ]);
    expect(qk.schoolMembers({}).slice(0, 2)).toEqual(["school", "members"]);
    expect(qk.schoolInvitations({}).slice(0, 2)).toEqual(["school", "invitations"]);
  });
});

describe("audit and overview requests", () => {
  it("platform variant sends tenantId, school variant hits its own path", async () => {
    const calls = stubFetch({ items: [], pagination: { page: 1, pageSize: 20, total: 0, pageCount: 0 } });
    await fetchPlatformAuditLogs({ tenantId: "t-1", action: "tenant.create" });
    await fetchSchoolAuditLogs({ action: "member.invite" });
    expect(new URL(calls[0]!.url, "http://x").pathname.endsWith("/platform/audit-logs")).toBe(true);
    expect(new URL(calls[0]!.url, "http://x").searchParams.get("tenantId")).toBe("t-1");
    expect(new URL(calls[1]!.url, "http://x").pathname.endsWith("/school/audit-logs")).toBe(true);
  });

  it("reads the school overview", async () => {
    const calls = stubFetch({ assignmentCount: 0 });
    await fetchSchoolOverview();
    expect(calls[0]!.url.endsWith("/school/reports/overview")).toBe(true);
  });
});
