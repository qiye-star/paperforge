// @vitest-environment happy-dom
/**
 * 「保存为我的模板」对话框（Task 12，D4/R22）——Approach A：mock 三个模板 hook。
 * 新名直接创建；重名 409 `duplicate_name` → 对话框里问「已有同名模板，覆盖它？」→ 按名从列表找 id → PUT。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@jianti/api-client";

import { buttonByText, click, createMount, flush, typeInto, type Mounted } from "../settings/shared/domTestUtils";
import { makeSettings } from "./paperFixtures";
import { TemplateDialog } from "./TemplateDialog";

const h = vi.hoisted(() => ({
  create: vi.fn(),
  replace: vi.fn(),
  listArgs: [] as unknown[][],
  templates: [] as { id: string; name: string }[],
}));

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    usePaperTemplates: (...args: unknown[]) => {
      h.listArgs.push(args);
      return { data: h.templates, refetch: async () => ({ data: h.templates }) };
    },
    useCreatePaperTemplate: () => ({ isPending: false, mutateAsync: (body: unknown) => h.create(body) }),
    useReplacePaperTemplate: () => ({ isPending: false, mutateAsync: (input: unknown) => h.replace(input) }),
  };
});

let mounted: Mounted;
let onClose: ReturnType<typeof vi.fn>;
let onSaved: ReturnType<typeof vi.fn>;
const settings = makeSettings({ subject: "英语", stage: "high", notice: "认真作答", columns: 2 });

beforeEach(() => {
  mounted = createMount();
  h.create.mockReset();
  h.replace.mockReset();
  h.listArgs = [];
  h.templates = [{ id: "t-9", name: "周测" }];
  onClose = vi.fn();
  onSaved = vi.fn();
});

afterEach(async () => {
  await mounted.unmount();
});

const expectedBody = (name: string) => ({
  name,
  subject: "英语",
  stage: "high",
  presetKey: "classroom_quiz",
  adjustables: { columns: 2, showCandidateInfo: true, notice: "认真作答", sections: settings.sections },
});

describe("TemplateDialog", () => {
  it("模板列表按试卷自己的学科 / 学段取；新名直接创建，成功提示并关闭", async () => {
    h.create.mockResolvedValue({ id: "t-1" });
    await mounted.render(<TemplateDialog settings={settings} onClose={onClose} onSaved={onSaved} />);
    expect(h.listArgs[0]).toEqual(["英语", "high"]);
    const input = document.querySelector<HTMLInputElement>('input[aria-label="模板名称"]')!;
    expect(input.maxLength).toBe(60);
    expect(buttonByText(document.body, "保存")?.disabled).toBe(true);
    await typeInto(input, " 单元测 ");
    await click(buttonByText(document.body, "保存"));
    await flush();
    expect(h.create).toHaveBeenCalledWith(expectedBody("单元测"));
    expect(onSaved).toHaveBeenCalledWith("已保存为我的模板");
  });

  it("重名 409 → 问是否覆盖 → 覆盖走 PUT（id 从列表按名找）", async () => {
    h.create.mockRejectedValue(new ApiError("duplicate_name", 409, "重名", {}));
    h.replace.mockResolvedValue({ id: "t-9" });
    await mounted.render(<TemplateDialog settings={settings} onClose={onClose} onSaved={onSaved} />);
    await typeInto(document.querySelector('input[aria-label="模板名称"]'), "周测");
    await click(buttonByText(document.body, "保存"));
    await flush();
    expect(document.body.textContent).toContain("已有同名模板，覆盖它？");
    expect(onSaved).not.toHaveBeenCalled();

    await click(buttonByText(document.body, "覆盖"));
    await flush();
    expect(h.replace).toHaveBeenCalledWith({ templateId: "t-9", body: expectedBody("周测") });
    expect(onSaved).toHaveBeenCalledWith("已保存为我的模板");
  });

  it("其余错误按 code 给文案、不关闭", async () => {
    h.create.mockRejectedValue(new ApiError("validation_failed", 422, "板块标题不能为空", {}));
    await mounted.render(<TemplateDialog settings={settings} onClose={onClose} onSaved={onSaved} />);
    await typeInto(document.querySelector('input[aria-label="模板名称"]'), "周测");
    await click(buttonByText(document.body, "保存"));
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("板块标题不能为空");
    expect(onSaved).not.toHaveBeenCalled();
    await click(buttonByText(document.body, "取消"));
    expect(onClose).toHaveBeenCalled();
  });
});
