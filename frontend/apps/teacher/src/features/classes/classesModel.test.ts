import { describe, expect, it } from "vitest";

import { ApiError, type ClassStudent, type StudentAccount } from "@jianti/api-client";

import {
  describeAddStudentError,
  describeCreateClassError,
  describeLinkAccountError,
  describeRemoveStudentError,
} from "./classErrors";
import { classMeta, currentSchoolYear, filterRoster, gradeOptions, linkableAccounts, schoolYearOptions } from "./classesModel";

function student(over: Partial<ClassStudent>): ClassStudent {
  return { id: "s", studentNo: "0901", name: "张三", seatNumber: null, account: null, ...over };
}

function apiError(code: string, status = 409): ApiError {
  return new ApiError(code, status, "服务端文案", {});
}

describe("classesModel", () => {
  it("学年：8 月起算新学年，下拉给上一 / 本 / 下一学年", () => {
    expect(currentSchoolYear(new Date(2026, 8, 28))).toBe("2026-2027");
    expect(currentSchoolYear(new Date(2026, 7, 1))).toBe("2026-2027");
    expect(currentSchoolYear(new Date(2026, 2, 1))).toBe("2025-2026");
    expect(schoolYearOptions(new Date(2026, 8, 28))).toEqual(["2025-2026", "2026-2027", "2027-2028"]);
  });

  it("年级选项按学段分组，覆盖小学到高中", () => {
    const options = gradeOptions();
    expect(options[0]).toEqual({ value: "一年级", label: "一年级", group: "小学" });
    expect(options.find((option) => option.value === "七年级")?.group).toBe("初中");
    expect(options.at(-1)).toEqual({ value: "高三", label: "高三", group: "高中" });
  });

  it("班级第二行：年级 · 学科 · 学年 · 人数", () => {
    expect(classMeta({ grade: "七年级", subject: "数学", schoolYear: "2026-2027", studentCount: 42 })).toBe(
      "七年级 · 数学 · 2026-2027 · 42 人",
    );
  });

  it("名单筛选：学号 / 姓名子串 + 账号状态，按学号自然序", () => {
    const roster = [
      student({ id: "a", studentNo: "10", name: "李四", account: { userId: "u", displayName: "李四" } }),
      student({ id: "b", studentNo: "9", name: "张三" }),
      student({ id: "c", studentNo: "2", name: "王五" }),
    ];
    expect(filterRoster(roster, "", "all").map((item) => item.id)).toEqual(["c", "b", "a"]);
    expect(filterRoster(roster, " 张 ", "all").map((item) => item.id)).toEqual(["b"]);
    expect(filterRoster(roster, "1", "all").map((item) => item.id)).toEqual(["a"]);
    expect(filterRoster(roster, "", "linked").map((item) => item.id)).toEqual(["a"]);
    expect(filterRoster(roster, "", "unlinked").map((item) => item.id)).toEqual(["c", "b"]);
  });

  it("关联账号候选只含未关联的账号", () => {
    const accounts: StudentAccount[] = [
      { userId: "u1", displayName: "乙", email: null, linkedStudentId: "s-1" },
      { userId: "u2", displayName: "甲", email: "a@x", linkedStudentId: null },
    ];
    expect(linkableAccounts(accounts).map((account) => account.userId)).toEqual(["u2"]);
  });
});

describe("classErrors：只按 code 分支，不透传服务端文案", () => {
  it("同一个 duplicate_name 在建班与加学生时是两句话", () => {
    expect(describeCreateClassError(apiError("duplicate_name"))).toContain("同名的班级");
    expect(describeAddStudentError(apiError("duplicate_name"))).toContain("你不任教的班级");
  });

  it("关联账号：已被占用 / 跨班不够格（404）各有可读提示", () => {
    expect(describeLinkAccountError(apiError("student_account_linked"))).toContain("已经关联了另一名学生");
    expect(describeLinkAccountError(apiError("not_found", 404))).toContain("你不任教的班级");
  });

  it("网络错误与未知码兜底；任何一句都不含服务端 detail", () => {
    expect(describeRemoveStudentError(new TypeError("fetch failed"))).toBe("网络异常，请稍后重试");
    expect(describeRemoveStudentError(apiError("weird_code", 500))).toBe("操作失败（weird_code）");
    for (const describe of [describeCreateClassError, describeAddStudentError, describeLinkAccountError, describeRemoveStudentError]) {
      expect(describe(apiError("not_found", 404))).not.toContain("服务端文案");
    }
  });
});
