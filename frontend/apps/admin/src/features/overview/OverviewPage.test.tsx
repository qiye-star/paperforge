// @vitest-environment happy-dom
/** 概览：运营版读租户 / 用户总数（pageSize=1 读 pagination.total），校管版走占位分支。 */
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { createUiMount, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformTenants: vi.fn(),
  usePlatformUsers: vi.fn(),
  audience: { current: "ops" as "ops" | "school" | null },
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, usePlatformTenants: h.usePlatformTenants, usePlatformUsers: h.usePlatformUsers };
});
vi.mock("../../audience", () => ({ useAudience: () => h.audience.current }));

import OverviewPage from "./OverviewPage";

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
  h.audience.current = "ops";
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const page = (total: number) => ({ data: { items: [], pagination: { page: 1, pageSize: 1, total, pageCount: total } }, isPending: false, isError: false });

describe("OverviewPage", () => {
  it("shows tenant and user counts for ops, asking each count with its own status filter", async () => {
    h.usePlatformTenants.mockImplementation((query: { status?: string }) => (query.status === "active" ? page(5) : query.status === "disabled" ? page(2) : page(7)));
    h.usePlatformUsers.mockReturnValue(page(41));
    await mounted.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    );
    const values = [...mounted.container.querySelectorAll(".overview-metric-value")].map((node) => node.textContent);
    expect(values).toEqual(["7", "5", "2", "41"]);
  });

  it("does not request platform data for school admins", async () => {
    h.audience.current = "school";
    await mounted.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    );
    expect(h.usePlatformTenants).not.toHaveBeenCalled();
    expect(h.usePlatformUsers).not.toHaveBeenCalled();
  });
});
