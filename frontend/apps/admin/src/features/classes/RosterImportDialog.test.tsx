// @vitest-environment happy-dom
/**
 * 名册导入对话框：预览错误表渲染全部行且没有确认键、无错时可确认、带账号 503 置灰、
 * 初始密码一次性展示（不可 Esc / 遮罩关闭、只能「我已保存」、关闭后清空）、2MB 客户端预检、下载 CSV。
 */
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, ROSTER_MAX_BYTES, type RosterImportResult } from "@jianti/api-client";
import { $body, clickEl, createUiMount, dialogByTitle, flushMotion, keyOn, queryDialog, type UiMounted } from "@jianti/ui/test-utils";
import { act } from "react";

const h = vi.hoisted(() => ({ dry: vi.fn(), imp: vi.fn(), reset: vi.fn() }));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return {
    ...actual,
    useRosterDryRun: () => ({ mutateAsync: h.dry, reset: h.reset }),
    useRosterImport: () => ({ mutateAsync: h.imp, reset: h.reset }),
  };
});

import { RosterImportDialog } from "./RosterImportDialog";

function result(patch: Partial<RosterImportResult> = {}): RosterImportResult {
  return {
    accounts: [],
    classId: "c1",
    createdCount: 0,
    dryRun: true,
    errors: [],
    failed: [],
    mode: "roster",
    rows: [
      { line: 2, studentNo: "0901", name: "张三", seatNumber: "1", action: "create" },
      { line: 3, studentNo: "0902", name: "李四", seatNumber: null, action: "update" },
    ],
    skipped: [],
    unchanged: 0,
    updatedCount: 0,
    valid: true,
    willCreate: 1,
    willCreateAccounts: 0,
    willUpdate: 1,
    ...patch,
  };
}

function rowErrors(count: number): RosterImportResult["errors"] {
  return Array.from({ length: count }, (_, index) => ({
    line: index + 2,
    field: index % 2 ? "name" : "studentNo",
    code: "required",
    message: `第 ${index + 2} 行：${index % 2 ? "姓名" : "学号"}不能为空`,
    reason: null,
  }));
}

const PASSWORD = "Zx9-secretPW";

function accountsResult(): RosterImportResult {
  return result({
    dryRun: false,
    mode: "account",
    createdCount: 2,
    accounts: [
      { studentNo: "0901", name: "张三", username: "ab12cd34-0901", initialPassword: PASSWORD },
      { studentNo: "0902", name: "李四", username: "ab12cd34-0902", initialPassword: "Qq7-otherPW" },
    ],
  });
}

let mounted: UiMounted;
let closed: ReturnType<typeof vi.fn>;

function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" data-reopen onClick={() => setOpen(true)}>
        reopen
      </button>
      <RosterImportDialog
        open={open}
        classId="c1"
        className="七年级(1)班"
        onClose={() => {
          closed();
          setOpen(false);
        }}
      />
    </>
  );
}

async function pick(file: File): Promise<void> {
  const input = $body<HTMLInputElement>("[data-roster-file]")!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flushMotion();
}

const csv = () => new File(["学号,姓名\n0901,张三\n"], "名册.csv", { type: "text/csv" });

beforeEach(async () => {
  closed = vi.fn();
  h.dry.mockReset();
  h.imp.mockReset();
  h.reset.mockReset();
  mounted = createUiMount();
  await mounted.render(<Harness />);
  await flushMotion();
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

describe("预览", () => {
  it("有错：渲染全部行错误（不截断到 50）+ 汇总，没有确认导入按钮", async () => {
    h.dry.mockResolvedValue(result({ valid: false, rows: [], errors: rowErrors(60) }));
    await pick(csv());

    const dialog = dialogByTitle("导入名册");
    const rows = dialog.querySelectorAll("[data-error-line]");
    expect(rows).toHaveLength(60);
    expect(rows[0]!.closest("tr")!.textContent).toContain("第 2 行：学号不能为空");
    expect(rows[59]!.closest("tr")!.textContent).toContain("第 61 行");
    expect(dialog.textContent).toContain("共 60 处错误，涉及 60 行");
    expect(dialog.querySelector("[data-roster-confirm]")).toBeNull();
    expect(h.dry).toHaveBeenCalledWith(expect.objectContaining({ classId: "c1", mode: "roster" }));
  });

  it("无错：显示将新增 / 将更新计数与行预览，确认按钮可用", async () => {
    h.dry.mockResolvedValue(result());
    await pick(csv());

    const dialog = dialogByTitle("导入名册");
    expect(dialog.textContent).toContain("将新增");
    expect(dialog.textContent).toContain("将更新");
    expect(dialog.querySelector("[data-roster-preview]")!.querySelectorAll("tbody tr")).toHaveLength(2);
    const confirm = dialog.querySelector<HTMLButtonElement>("[data-roster-confirm]")!;
    expect(confirm.disabled).toBe(false);
    expect(dialog.querySelector("[data-roster-errors]")).toBeNull();
  });

  it("valid:false 但 errors 为空时也不给确认键（以 valid 为准）", async () => {
    h.dry.mockResolvedValue(result({ valid: false, errors: [] }));
    await pick(csv());
    expect(dialogByTitle("导入名册").querySelector("[data-roster-confirm]")).toBeNull();
  });

  it("超过 2MB：客户端拦下，不发预览请求", async () => {
    const big = csv();
    Object.defineProperty(big, "size", { value: ROSTER_MAX_BYTES + 1 });
    await pick(big);
    expect(h.dry).not.toHaveBeenCalled();
    expect(dialogByTitle("导入名册").querySelector("[data-roster-file-error]")!.textContent).toContain("2MB");
  });

  it("切到带账号会重新预览；503 casdoor_admin_unavailable 时置灰并退回仅名册", async () => {
    h.dry.mockImplementation(async (input: { mode: string }) => {
      if (input.mode === "account") {
        throw new ApiError("casdoor_admin_unavailable", 503, "x", {});
      }
      return result();
    });
    await pick(csv());
    const dialog = dialogByTitle("导入名册");
    await clickEl(dialog.querySelector('[data-roster-mode="account"]'));
    await flushMotion();

    expect(h.dry).toHaveBeenCalledTimes(3); // 初次 roster、account（503）、退回 roster
    expect(h.dry.mock.calls[1]![0].mode).toBe("account");
    expect(h.dry.mock.calls[2]![0].mode).toBe("roster");
    const account = dialog.querySelector<HTMLInputElement>('[data-roster-mode="account"]')!;
    expect(account.disabled).toBe(true);
    expect(dialog.textContent).toContain("未配置账号服务，请联系平台运营");
    expect(dialog.querySelector<HTMLInputElement>('[data-roster-mode="roster"]')!.checked).toBe(true);
  });
});

describe("导入结果与一次性密码", () => {
  async function importWithAccounts() {
    h.dry.mockResolvedValue(result({ mode: "account", willCreateAccounts: 2 }));
    h.imp.mockResolvedValue(accountsResult());
    await pick(csv());
    const dialog = dialogByTitle("导入名册");
    await clickEl(dialog.querySelector('[data-roster-mode="account"]'));
    await flushMotion();
    await clickEl(dialog.querySelector("[data-roster-confirm]"));
    await flushMotion();
  }

  it("带账号：显示初始密码表、仅显示一次的常驻提示、下载按钮", async () => {
    await importWithAccounts();
    expect(h.imp).toHaveBeenCalledWith(expect.objectContaining({ mode: "account", classId: "c1" }));
    const dialog = dialogByTitle("导入名册");
    expect(dialog.querySelector("[data-roster-passwords]")!.textContent).toContain(PASSWORD);
    expect(dialog.querySelector("[data-secret-note]")!.textContent).toContain("仅显示一次，关闭后无法再次查看");
    expect(dialog.querySelector("[data-roster-download-passwords]")).not.toBeNull();
  });

  it("密码由一次性密码面板展示：清单含每名学生的密码、有复制键，且不再另放「完成 / 关闭」按钮", async () => {
    await importWithAccounts();
    const dialog = dialogByTitle("导入名册");
    const value = dialog.querySelector("[data-secret-value]")!.textContent!;
    expect(value).toContain("学号	姓名	用户名	初始密码");
    expect(value).toContain(`0901	张三	ab12cd34-0901	${PASSWORD}`);
    expect(value).toContain("0902	李四	ab12cd34-0902	Qq7-otherPW");
    expect(dialog.querySelector("[data-secret-copy]")).not.toBeNull();
    expect(dialog.querySelector("[data-roster-done]")).toBeNull();
    expect(dialog.querySelectorAll("[data-secret-ack]")).toHaveLength(1);
  });

  it("显示密码期间挂了离开页面确认；点「我已保存，关闭」后摘掉", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    try {
      await importWithAccounts();
      expect(add.mock.calls.some(([type]) => type === "beforeunload")).toBe(true);
      await clickEl(dialogByTitle("导入名册").querySelector("[data-secret-ack]"));
      await flushMotion();
      expect(remove.mock.calls.some(([type]) => type === "beforeunload")).toBe(true);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it("显示密码期间 Esc 与点遮罩都关不掉，没有右上角关闭，只能点「我已保存」", async () => {
    await importWithAccounts();
    await keyOn(document.activeElement ?? document.body, "Escape");
    await flushMotion();
    expect(queryDialog("导入名册")).not.toBeNull();

    const backdrop = document.body.querySelector<HTMLElement>(".ui-scrim");
    if (backdrop) await clickEl(backdrop);
    await flushMotion();
    expect(queryDialog("导入名册")).not.toBeNull();
    expect(closed).not.toHaveBeenCalled();
    expect(dialogByTitle("导入名册").querySelector("[aria-label=\"关闭\"]")).toBeNull();

    await clickEl(dialogByTitle("导入名册").querySelector("[data-secret-ack]"));
    await flushMotion();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(queryDialog("导入名册")).toBeNull();
  });

  it("关闭后清空：再次打开看不到结果，页面里也找不到密码，mutation 被 reset", async () => {
    await importWithAccounts();
    await clickEl(dialogByTitle("导入名册").querySelector("[data-secret-ack]"));
    await flushMotion();
    expect(document.body.textContent).not.toContain(PASSWORD);
    expect(h.reset).toHaveBeenCalled();

    await clickEl($body("[data-reopen]"));
    await flushMotion();
    const dialog = dialogByTitle("导入名册");
    expect(dialog.querySelector("[data-roster-result]")).toBeNull();
    expect(document.body.textContent).not.toContain(PASSWORD);
    expect(dialog.querySelector("[data-roster-file]")).not.toBeNull();
  });

  it("下载初始密码：生成带 BOM 的 CSV Blob，密码原样", async () => {
    const blobs: Blob[] = [];
    const createUrl = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:x";
    });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() }));
    try {
      await importWithAccounts();
      await clickEl(dialogByTitle("导入名册").querySelector("[data-roster-download-passwords]"));
      expect(createUrl).toHaveBeenCalledTimes(1);
      const text = await blobs[0]!.text();
      expect(text.startsWith("﻿学号,姓名,用户名,初始密码")).toBe(true);
      expect(text).toContain(`0901,张三,ab12cd34-0901,${PASSWORD}`);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("仅名册导入：没有密码区，普通「完成」可关闭", async () => {
    h.dry.mockResolvedValue(result());
    h.imp.mockResolvedValue(result({ dryRun: false, createdCount: 1, updatedCount: 1 }));
    await pick(csv());
    const dialog = dialogByTitle("导入名册");
    await clickEl(dialog.querySelector("[data-roster-confirm]"));
    await flushMotion();
    expect(dialogByTitle("导入名册").querySelector("[data-roster-passwords]")).toBeNull();
    expect(dialogByTitle("导入名册").querySelector("[data-roster-done]")!.textContent).toBe("完成");
  });

  it("真实导入回 422 roster_invalid：把 extra.errors 当作错误表展示，不写库", async () => {
    h.dry.mockResolvedValue(result());
    h.imp.mockRejectedValue(
      new ApiError("roster_invalid", 422, "x", {
        errors: [{ line: 5, field: "name", code: "rename_not_allowed", message: "第 5 行：学号 0905 已属于「王五」，不能改名", reason: "rename_not_allowed" }],
      }),
    );
    await pick(csv());
    const dialog = dialogByTitle("导入名册");
    await clickEl(dialog.querySelector("[data-roster-confirm]"));
    await flushMotion();
    expect(dialogByTitle("导入名册").querySelectorAll("[data-error-line]")).toHaveLength(1);
    expect(dialogByTitle("导入名册").querySelector("[data-roster-confirm]")).toBeNull();
  });

  it("带账号真实导入回 503：提示固定文案并把带账号置灰", async () => {
    h.dry.mockResolvedValue(result({ mode: "account" }));
    h.imp.mockRejectedValue(new ApiError("casdoor_admin_unavailable", 503, "x", {}));
    await pick(csv());
    const dialog = dialogByTitle("导入名册");
    await clickEl(dialog.querySelector('[data-roster-mode="account"]'));
    await flushMotion();
    await clickEl(dialog.querySelector("[data-roster-confirm]"));
    await flushMotion();
    const after = dialogByTitle("导入名册");
    expect(after.querySelector("[data-roster-import-error]")!.textContent).toBe("未配置账号服务，请联系平台运营");
    expect(after.querySelector<HTMLInputElement>('[data-roster-mode="account"]')!.disabled).toBe(true);
  });
});
