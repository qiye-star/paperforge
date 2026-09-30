// @vitest-environment happy-dom
/** 任教教师：本地校验（重复 / 无主讲 / 未选人）、服务端 class_teachers_invalid 的文案、回填与提交体、纯函数。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type ClassTeacherCandidate } from "@jianti/api-client";
import { $body, clickEl, createUiMount, dialogByTitle, flushMotion, pickOption, type UiMounted } from "@jianti/ui/test-utils";

import { describeTeachersError } from "./classErrors";
import { ClassTeachersDialog } from "./ClassTeachersDialog";
import {
  currentTeaching,
  draftFromCurrent,
  draftToRequest,
  newTeacherRow,
  validateTeacherDraft,
} from "./classesModel";

function member(id: string, name: string, patch: Partial<ClassTeacherCandidate> = {}): ClassTeacherCandidate {
  return { userId: id, displayName: name, email: `${id}@x.cn`, role: "teacher", status: "active", classes: [], ...patch };
}

const MEMBERS: ClassTeacherCandidate[] = [
  member("u1", "王老师", { classes: [{ classId: "c1", name: "七1", role: "lead", isHead: true }] }),
  member("u2", "李老师", { classes: [{ classId: "c1", name: "七1", role: "assistant", isHead: false }] }),
  member("u3", "赵老师"),
  member("u4", "钱老师", { status: "disabled" }),
];

describe("纯函数", () => {
  it("currentTeaching：从成员的 classes 反推班主任与任教（lead 在前）", () => {
    const current = currentTeaching(MEMBERS, "c1");
    expect(current.headTeacherId).toBe("u1");
    expect(current.teachers.map((t) => [t.userId, t.role])).toEqual([["u1", "lead"], ["u2", "assistant"]]);
    expect(currentTeaching(MEMBERS, "other")).toEqual({ headTeacherId: null, teachers: [] });
  });

  it("validateTeacherDraft：未选人 / 重复 / 无 lead / 合法", () => {
    expect(validateTeacherDraft({ headTeacherId: null, rows: [newTeacherRow(null, "lead")] })).toEqual({ code: "incomplete_row" });
    expect(
      validateTeacherDraft({ headTeacherId: null, rows: [newTeacherRow("u1", "lead"), newTeacherRow("u1", "assistant")] }),
    ).toEqual({ code: "duplicate_teacher", userId: "u1" });
    expect(validateTeacherDraft({ headTeacherId: null, rows: [newTeacherRow("u1", "assistant")] })).toEqual({ code: "no_lead" });
    const ok = { headTeacherId: "u3", rows: [newTeacherRow("u1", "lead"), newTeacherRow("u2", "assistant")] };
    expect(validateTeacherDraft(ok)).toBeNull();
    expect(draftToRequest(ok)).toEqual({
      headTeacherId: "u3",
      teachers: [{ userId: "u1", role: "lead" }, { userId: "u2", role: "assistant" }],
    });
  });

  it("没有任教时回填一个空的主讲行", () => {
    const draft = draftFromCurrent({ headTeacherId: null, teachers: [] });
    expect(draft.rows).toHaveLength(1);
    expect(draft.rows[0]).toMatchObject({ userId: null, role: "lead" });
  });
});

describe("describeTeachersError（只看错误码 / extra，不看 detail）", () => {
  const nameOf = (id: string) => ({ u4: "钱老师" })[id as "u4"] ?? "该教师";

  it("class_teachers_invalid 带 userIds：点名不可用的成员", () => {
    const text = describeTeachersError(new ApiError("class_teachers_invalid", 422, "随便什么文案", { userIds: ["u4"] }), nameOf);
    expect(text).toContain("钱老师");
    expect(text).toContain("已停用或不是本校教师");
  });

  it("class_teachers_invalid 不带 userIds：通用规则提示", () => {
    const text = describeTeachersError(new ApiError("class_teachers_invalid", 422, "同一位教师不能重复出现", {}), nameOf);
    expect(text).toContain("至少要有一位主讲教师");
  });

  it("not_found / 其他码 / 非 ApiError", () => {
    expect(describeTeachersError(new ApiError("not_found", 404, "x", {}), nameOf)).toContain("班级不存在");
    expect(describeTeachersError(new ApiError("boom", 500, "x", {}), nameOf)).toBe("操作失败（boom）");
    expect(describeTeachersError(new Error("net"), nameOf)).toContain("网络");
  });
});

describe("对话框", () => {
  let mounted: UiMounted;
  let onSubmit: ReturnType<typeof vi.fn>;

  async function open(props: Partial<React.ComponentProps<typeof ClassTeachersDialog>> = {}) {
    await mounted.render(
      <ClassTeachersDialog
        open
        className="七年级(1)班"
        members={MEMBERS}
        current={currentTeaching(MEMBERS, "c1")}
        onSubmit={onSubmit}
        onClose={() => undefined}
        {...props}
      />,
    );
    await flushMotion();
  }

  beforeEach(() => {
    onSubmit = vi.fn();
    mounted = createUiMount();
  });
  afterEach(async () => {
    await mounted.unmount();
    document.body.innerHTML = "";
  });

  it("按当前任教回填；停用教师不进候选（已选的除外）；保存提交 PUT 体", async () => {
    await open();
    const dialog = dialogByTitle("设置任教教师");
    expect(dialog.querySelectorAll("[data-teacher-row]")).toHaveLength(2);
    await clickEl(dialog.querySelector("[data-class-teachers-submit]"));
    expect(onSubmit).toHaveBeenCalledWith({
      headTeacherId: "u1",
      teachers: [{ userId: "u1", role: "lead" }, { userId: "u2", role: "assistant" }],
    });
  });

  it("重复选人：本地拦截并提示，不提交", async () => {
    await open();
    const dialog = dialogByTitle("设置任教教师");
    await pickOption("任课教师 2", "王老师", dialog);
    await clickEl(dialog.querySelector("[data-class-teachers-submit]"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dialog.querySelector("[data-class-teachers-error]")!.textContent).toContain("王老师 重复出现了");
  });

  it("没有主讲：本地拦截并提示", async () => {
    await open();
    const dialog = dialogByTitle("设置任教教师");
    await pickOption("任课教师 1 的角色", "协助", dialog);
    await clickEl(dialog.querySelector("[data-class-teachers-submit]"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dialog.querySelector("[data-class-teachers-error]")!.textContent).toContain("至少要有一位主讲教师");
  });

  it("添加一行但没选人：提示选择或删除", async () => {
    await open();
    const dialog = dialogByTitle("设置任教教师");
    await clickEl(dialog.querySelector("[data-add-teacher-row]"));
    await clickEl(dialog.querySelector("[data-class-teachers-submit]"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(dialog.querySelector("[data-class-teachers-error]")!.textContent).toContain("还没有选择教师");
  });

  it("显示服务端错误；候选加载失败时不能保存", async () => {
    await open({ error: "这些成员已停用或不是本校教师：钱老师。请换人后再保存" });
    expect($body("[data-class-teachers-error]")!.textContent).toContain("钱老师");
    await open({ error: null, membersError: "网络异常，请稍后重试" });
    expect(dialogByTitle("设置任教教师").querySelector<HTMLButtonElement>("[data-class-teachers-submit]")!.disabled).toBe(true);
  });
});
