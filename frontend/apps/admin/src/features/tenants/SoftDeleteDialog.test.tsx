// @vitest-environment happy-dom
/** 软删除确认：必须逐字输入租户名称才能点确认；文案写明 90 天保留。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { $body, clickEl, createUiMount, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { SoftDeleteDialog } from "./SoftDeleteDialog";

let mounted: UiMounted;
beforeEach(() => {
  mounted = createUiMount();
});
afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

const confirmButton = () => $body<HTMLButtonElement>("[data-dialog-confirm]");

describe("SoftDeleteDialog", () => {
  it("keeps the confirm button disabled until the exact name is typed", async () => {
    const onConfirm = vi.fn();
    await mounted.render(<SoftDeleteDialog open tenantName="实验中学" onConfirm={onConfirm} onCancel={() => {}} />);

    expect(confirmButton()?.disabled).toBe(true);
    expect(document.body.textContent).toContain("90 天");

    await typeValue($body("[data-dialog-input]"), "实验中");
    expect(confirmButton()?.disabled).toBe(true);
    await typeValue($body("[data-dialog-input]"), "实验中学 ");
    expect(confirmButton()?.disabled).toBe(true);

    await typeValue($body("[data-dialog-input]"), "实验中学");
    expect(confirmButton()?.disabled).toBe(false);
    await clickEl(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith("实验中学");
  });

  it("does not submit through Enter while the name does not match", async () => {
    const onConfirm = vi.fn();
    await mounted.render(<SoftDeleteDialog open tenantName="实验中学" onConfirm={onConfirm} onCancel={() => {}} />);
    await typeValue($body("[data-dialog-input]"), "错的");
    $body<HTMLFormElement>("#soft-delete-form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("clears the typed name when reopened and shows a server error", async () => {
    await mounted.render(<SoftDeleteDialog open tenantName="实验中学" error="输入的名称与租户名称不一致" onConfirm={() => {}} onCancel={() => {}} />);
    await typeValue($body("[data-dialog-input]"), "实验中学");
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("不一致");
    await mounted.render(<SoftDeleteDialog open={false} tenantName="实验中学" onConfirm={() => {}} onCancel={() => {}} />);
    await mounted.render(<SoftDeleteDialog open tenantName="实验中学" onConfirm={() => {}} onCancel={() => {}} />);
    expect($body<HTMLInputElement>("[data-dialog-input]")?.value).toBe("");
  });
});
