// @vitest-environment happy-dom
/** 班级页：列表渲染、学年 / 年级 / 名称筛选、已归档开关走 includeArchived、点行打开详情抽屉（名册 + 任教教师 + 导入入口）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import type { ClassSummary } from "@jianti/api-client";
import { $body, clickEl, createUiMount, flushMotion, pickOption, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  useClasses: vi.fn(),
  useCreateClass: vi.fn(),
  useClass: vi.fn(),
  useSchoolTeacherOptions: vi.fn(),
  useStudentAccounts: vi.fn(),
  setEmail: vi.fn().mockResolvedValue({ userId: "u9", email: null }),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  const idle = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() });
  return {
    ...actual,
    useClasses: h.useClasses,
    useCreateClass: h.useCreateClass,
    useClass: h.useClass,
    useSchoolTeacherOptions: h.useSchoolTeacherOptions,
    useStudentAccounts: h.useStudentAccounts,
    useAddClassStudent: idle,
    useSchoolStudentResetPassword: idle,
    useSetStudentEmail: () => ({ mutate: vi.fn(), mutateAsync: h.setEmail, isPending: false, reset: vi.fn() }),
    useLinkStudentAccount: idle,
    useRemoveClassStudent: idle,
    useUpdateClass: idle,
    useReplaceClassTeachers: idle,
    useRosterDryRun: idle,
    useRosterImport: idle,
  };
});

import ClassesPage from "./ClassesPage";

function klass(id: string, patch: Partial<ClassSummary> = {}): ClassSummary {
  return { id, name: `班${id}`, grade: "七年级", subject: "数学", schoolYear: "2026-2027", archived: false, studentCount: 3, myRole: null, ...patch };
}

const CLASSES = [klass("1"), klass("2", { grade: "八年级", schoolYear: "2025-2026" }), klass("3", { archived: true, name: "旧班" })];

let mounted: UiMounted;

beforeEach(async () => {
  h.useClasses.mockImplementation((includeArchived: boolean) => ({
    data: CLASSES.filter((item) => includeArchived || !item.archived),
    isPending: false,
    isError: false,
  }));
  h.useCreateClass.mockReturnValue({ mutate: vi.fn(), isPending: false });
  h.useClass.mockReturnValue({
    data: {
      ...CLASSES[0]!,
      students: [
        { id: "s1", studentNo: "0901", name: "张三", seatNumber: "1", account: null },
        { id: "s2", studentNo: "0902", name: "李四", seatNumber: null, account: { userId: "u9", displayName: "li4", email: null } },
      ],
    },
    isPending: false,
    isError: false,
  });
  h.useSchoolTeacherOptions.mockReturnValue({
    data: [
      { userId: "t1", displayName: "王老师", email: null, role: "teacher", status: "active", classes: [{ classId: "1", name: "班1", role: "lead", isHead: true }] },
    ],
    isPending: false,
    isError: false,
  });
  h.useStudentAccounts.mockReturnValue({ data: [], isPending: false, isError: false });
  mounted = createUiMount();
  await mounted.render(<ClassesPage />);
  await flushMotion();
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
});

const rowNames = () => [...mounted.container.querySelectorAll("tbody tr")].map((row) => row.querySelector("b")?.textContent);

describe("ClassesPage", () => {
  it("默认不含已归档；勾选「显示已归档」后 includeArchived=true", async () => {
    expect(rowNames()).toEqual(["班1", "班2"]);
    expect(h.useClasses).toHaveBeenLastCalledWith(false);
    await clickEl(mounted.container.querySelector('[role="checkbox"]'));
    expect(h.useClasses).toHaveBeenLastCalledWith(true);
    expect(rowNames()).toContain("旧班");
  });

  it("学年 / 年级 / 名称筛选", async () => {
    await pickOption("学年", "2025-2026");
    expect(rowNames()).toEqual(["班2"]);
    await pickOption("学年", "全部学年");
    await pickOption("年级", "七年级");
    expect(rowNames()).toEqual(["班1"]);
    await typeValue(mounted.container.querySelector('input[aria-label="搜索班级"]'), "不存在");
    expect(mounted.container.textContent).toContain("没有符合条件的班级");
  });

  it("点行打开详情抽屉：名册、任教教师、导入名册入口", async () => {
    await clickEl(mounted.container.querySelector("tbody tr"));
    await flushMotion();
    const sheet = $body(".class-detail")!;
    expect(sheet.querySelectorAll("[data-student-id]")).toHaveLength(2);
    expect(sheet.querySelector("[data-head-teacher]")!.textContent).toBe("王老师");
    expect(sheet.querySelector("[data-roster-import-open]")).not.toBeNull();
    expect(sheet.querySelector('[data-account-state="linked"]')!.textContent).toBe("li4");
  });

  it("名册：已关联账号的学生有「重置密码」「绑定邮箱」，未关联的没有；邮箱状态写在账号下面", async () => {
    await clickEl(mounted.container.querySelector("tbody tr"));
    await flushMotion();
    const sheet = $body(".class-detail")!;
    expect(sheet.querySelectorAll("[data-reset-student-password]")).toHaveLength(1);
    expect(sheet.querySelectorAll("[data-bind-email]")).toHaveLength(1);
    expect(sheet.querySelector("[data-bind-email]")!.textContent).toContain("绑定邮箱");
    expect(sheet.querySelector("[data-account-email]")!.textContent).toBe("未绑定邮箱");
  });

  it("名册：点「绑定邮箱」打开对话框，保存时带学生 id 与邮箱", async () => {
    await clickEl(mounted.container.querySelector("tbody tr"));
    await flushMotion();
    await clickEl($body("[data-bind-email]"));
    await flushMotion();
    await typeValue($body('input[name="email"]'), "li4@example.com");
    await clickEl($body("[data-save-email]"));
    expect(h.setEmail).toHaveBeenCalledWith({ studentId: "s2", email: "li4@example.com" });
  });
});
