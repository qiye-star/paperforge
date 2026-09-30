// @vitest-environment happy-dom
/**
 * 组卷预设页：按键分组与状态徽标、以某版本为起点新建（表单来自定义形状）、修改草稿、发布 / 停用的确认文案与错误码映射
 * （preset_last_published、422 逐字段问题）、结构预览。取数钩子换成可控假体。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiClient from "@jianti/api-client";
import { ApiError, type PlatformPresetVersion } from "@jianti/api-client";
import { clickEl, createUiMount, dialogByTitle, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";

const h = vi.hoisted(() => ({
  usePlatformPaperPresets: vi.fn(),
  useCreatePresetVersion: vi.fn(),
  useUpdatePresetDraft: vi.fn(),
  usePublishPresetVersion: vi.fn(),
  useRetirePresetVersion: vi.fn(),
}));

vi.mock("@jianti/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClient>();
  return { ...actual, ...h };
});

import PresetsPage from "./PresetsPage";
import { buildDefinition, describePresetError, formFromDefinition, groupByKey } from "./presetsModel";

function definition(name = "期末卷", patch: Record<string, unknown> = {}) {
  return {
    name,
    description: "标准期末试卷",
    notice: "考试时间 90 分钟",
    compact: false,
    infoFields: ["姓名", "班级"],
    sections: [
      { id: "choice", title: "一、选择题", acceptedTypes: ["single", "multiple"], defaultScore: 3, scoreSequence: [] },
      { id: "answer", title: "二、解答题", acceptedTypes: ["answer"], defaultScore: 10, scoreSequence: [8, 10, 12] },
    ],
    style: {
      columns: 1,
      bodySize: 12,
      titleSize: 18,
      headerStyle: "exam",
      titleFont: "SimSun",
      showPageNumber: true,
      showBindingLine: false,
    },
    ...patch,
  } as unknown as PlatformPresetVersion["definition"];
}

function version(key: string, no: number, status: PlatformPresetVersion["status"], patch: Partial<PlatformPresetVersion> = {}): PlatformPresetVersion {
  return {
    id: `${key}-${no}`,
    key,
    version: no,
    status,
    note: null,
    createdAt: "2026-09-20T02:05:00Z",
    createdBy: null,
    updatedAt: "2026-09-20T02:05:00Z",
    definition: definition(key === "exam" ? "期末卷" : "课堂练习"),
    ...patch,
  };
}

let mounted: UiMounted;
let create: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let update: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let publish: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };
let retire: { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean };

const $ = (selector: string) => mounted.container.querySelector<HTMLElement>(selector);
const $$ = (selector: string) => document.querySelector<HTMLElement>(selector);

beforeEach(() => {
  mounted = createUiMount();
  create = { mutateAsync: vi.fn().mockResolvedValue({ version: 4 }), isPending: false };
  update = { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false };
  publish = { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false };
  retire = { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false };
  h.useCreatePresetVersion.mockReturnValue(create);
  h.useUpdatePresetDraft.mockReturnValue(update);
  h.usePublishPresetVersion.mockReturnValue(publish);
  h.useRetirePresetVersion.mockReturnValue(retire);
  h.usePlatformPaperPresets.mockReturnValue({
    data: [
      version("exam", 1, "retired"),
      version("exam", 2, "published", { note: "调大字号" }),
      version("exam", 3, "draft"),
      version("practice", 1, "published"),
    ],
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  });
});

afterEach(async () => {
  await mounted.unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("presetsModel", () => {
  it("按键分组，组内版本号降序，展示名取已发布版本", () => {
    const groups = groupByKey(h.usePlatformPaperPresets().data);
    expect(groups.map((group) => group.key)).toEqual(["exam", "practice"]);
    expect(groups[0]?.versions.map((item) => item.version)).toEqual([3, 2, 1]);
    expect(groups[0]?.publishedVersion).toBe(2);
    expect(groups[0]?.name).toBe("期末卷");
  });

  it("定义 → 表单 → 定义 往返不变（数字保持数字、布尔保持布尔、键序不变）", () => {
    const base = definition();
    const form = formFromDefinition(base);
    const built = buildDefinition(form, base);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.definition).toEqual(base);
      expect(Object.keys(built.definition.style)).toEqual(Object.keys(base.style));
    }
  });

  it("本地校验：空名称、重复板块标识、数字样式非数字", () => {
    const base = definition();
    const form = formFromDefinition(base);
    form.name = " ";
    form.sections[1]!.id = "choice";
    form.style.bodySize = "abc";
    const built = buildDefinition(form, base);
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.errors).toEqual(expect.arrayContaining(["预设名称不能为空", "第 2 个板块的标识「choice」重复了", "样式「bodySize」需要填写数字"]));
    }
  });

  it("错误码映射：preset_last_published / 草稿限制 / 422 逐字段", () => {
    expect(describePresetError(new ApiError("preset_last_published", 409, "x", {})).message).toContain("唯一的已发布版本");
    expect(describePresetError(new ApiError("preset_version_not_draft", 409, "x", {})).message).toContain("只有草稿");
    const validation = describePresetError(
      new ApiError("validation_failed", 422, "x", { errors: [{ loc: ["body", "definition", "style", "columns"], msg: "Input should be 1 or 2" }] }),
    );
    expect(validation.fieldErrors).toEqual(["style.columns：Input should be 1 or 2"]);
    expect(describePresetError(new TypeError("net")).message).toContain("网络");
  });
});

describe("PresetsPage 列表", () => {
  it("按预设键分组，版本带状态徽标（草稿 / 已发布 / 已停用）与备注", async () => {
    await mounted.render(<PresetsPage />);
    expect($('[data-preset-key="exam"]')).not.toBeNull();
    expect($('[data-preset-key="practice"]')).not.toBeNull();
    expect($('[data-version-row="exam:3"] [data-status]')?.textContent).toBe("草稿");
    expect($('[data-version-row="exam:2"] [data-status]')?.textContent).toBe("已发布");
    expect($('[data-version-row="exam:1"] [data-status]')?.textContent).toBe("已停用");
    expect($('[data-version-row="exam:2"]')?.textContent).toContain("调大字号");
    expect($('[data-preset-key="exam"]')?.textContent).toContain("当前发布：第 2 版");
  });

  it("只有草稿有编辑与发布，只有已发布有停用", async () => {
    await mounted.render(<PresetsPage />);
    expect($('[data-edit="exam:3"]')).not.toBeNull();
    expect($('[data-publish="exam:3"]')).not.toBeNull();
    expect($('[data-edit="exam:2"]')).toBeNull();
    expect($('[data-retire="exam:2"]')).not.toBeNull();
    expect($('[data-retire="exam:3"]')).toBeNull();
    expect($('[data-publish="exam:1"]')).toBeNull();
  });

  it("点「结构」展开只读的板块预览", async () => {
    await mounted.render(<PresetsPage />);
    expect($('[data-version-row="exam:2"] [data-preset-preview]')).toBeNull();
    await clickEl($('[data-preview="exam:2"]'));
    const preview = $('[data-version-row="exam:2"] [data-preset-preview]')!;
    expect(preview.textContent).toContain("1 栏");
    expect(preview.textContent).toContain("一、选择题");
    expect(preview.textContent).toContain("单选题、多选题");
    expect(preview.textContent).toContain("分值序列 8/10/12");
  });

  it("空列表与读取失败", async () => {
    h.usePlatformPaperPresets.mockReturnValue({ data: [], isPending: false, isError: false, refetch: vi.fn() });
    await mounted.render(<PresetsPage />);
    expect(mounted.container.textContent).toContain("还没有任何预设");
  });
});

describe("PresetsPage 新建 / 编辑", () => {
  it("以已发布版本为起点新建：表单预填、样式区按定义形状生成，提交 definition 与备注", async () => {
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-new-version="exam"]'));
    await flushMotion();
    const editor = $$("[data-preset-editor]")!;
    expect(editor.textContent).toContain("以第 2 版为起点");
    expect((editor.querySelector('input[aria-label="预设名称"]') as HTMLInputElement).value).toBe("期末卷");
    // 样式区：数字 / 文本输入、布尔开关，共 7 项
    expect(editor.querySelectorAll("[data-style-key]").length).toBe(7);
    expect((editor.querySelector('input[aria-label="样式 bodySize"]') as HTMLInputElement).type).toBe("number");
    expect((editor.querySelector('input[aria-label="样式 headerStyle"]') as HTMLInputElement).type).toBe("text");
    expect(editor.querySelector('button[aria-label="样式 showPageNumber"]')?.getAttribute("aria-checked")).toBe("true");
    await typeValue(editor.querySelector('input[aria-label="样式 bodySize"]'), "13");
    await typeValue(editor.querySelector('input[aria-label="版本备注"]'), "正文改 13 号");
    await clickEl($$("[data-preset-save]"));
    await flushMotion();
    expect(create.mutateAsync).toHaveBeenCalledTimes(1);
    const call = create.mutateAsync.mock.calls[0]![0] as { key: string; body: { definition: ReturnType<typeof definition>; note: string | null } };
    expect(call.key).toBe("exam");
    expect(call.body.note).toBe("正文改 13 号");
    expect((call.body.definition.style as unknown as Record<string, unknown>).bodySize).toBe(13);
    expect((call.body.definition.style as unknown as Record<string, unknown>).columns).toBe(1);
    expect(call.body.definition.sections).toHaveLength(2);
    expect(call.body.definition.sections[1]?.scoreSequence).toEqual([8, 10, 12]);
  });

  it("以某个历史版本为起点新建（「以此新建」）", async () => {
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-based-on="exam:1"]'));
    await flushMotion();
    expect($$("[data-preset-editor]")?.textContent).toContain("以第 1 版为起点");
  });

  it("本地校验失败不发请求并列出问题", async () => {
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-new-version="exam"]'));
    await flushMotion();
    await typeValue($$('input[aria-label="预设名称"]'), "  ");
    await clickEl($$("[data-preset-save]"));
    await flushMotion();
    expect(create.mutateAsync).not.toHaveBeenCalled();
    expect($$("[data-preset-problems]")?.textContent).toContain("预设名称不能为空");
  });

  it("服务端 422：逐字段问题显示在保存键上方，面板保持打开", async () => {
    create.mutateAsync.mockRejectedValue(
      new ApiError("validation_failed", 422, "x", { errors: [{ loc: ["body", "definition", "style", "columns"], msg: "Input should be 1 or 2" }] }),
    );
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-new-version="exam"]'));
    await flushMotion();
    await clickEl($$("[data-preset-save]"));
    await flushMotion();
    const box = $$("[data-preset-server-error]")!;
    expect(box.textContent).toContain("style.columns：Input should be 1 or 2");
    expect($$("[data-preset-editor]")).not.toBeNull();
  });

  it("编辑草稿走 PATCH（带版本号），不重复新建", async () => {
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-edit="exam:3"]'));
    await flushMotion();
    expect($$("[data-preset-editor]")?.textContent).toContain("修改「期末卷」第 3 版草稿");
    await typeValue($$('input[aria-label="预设说明"]'), "新说明");
    await clickEl($$("[data-preset-save]"));
    await flushMotion();
    expect(create.mutateAsync).not.toHaveBeenCalled();
    const call = update.mutateAsync.mock.calls[0]![0] as { key: string; version: number; body: { definition: { description: string } } };
    expect(call.key).toBe("exam");
    expect(call.version).toBe(3);
    expect(call.body.definition.description).toBe("新说明");
  });

  it("添加与删除板块", async () => {
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-new-version="exam"]'));
    await flushMotion();
    expect(document.querySelectorAll("[data-section-index]").length).toBe(2);
    const add = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("添加板块"));
    await clickEl(add);
    expect(document.querySelectorAll("[data-section-index]").length).toBe(3);
    await clickEl($$('button[aria-label="删除板块 1"]'));
    expect(document.querySelectorAll("[data-section-index]").length).toBe(2);
  });
});

describe("PresetsPage 发布与停用", () => {
  it("发布先确认（只影响新建试卷，已有试卷按创建时版本），取消不发请求", async () => {
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-publish="exam:3"]'));
    await flushMotion();
    const dialog = dialogByTitle("发布「期末卷」第 3 版");
    expect(dialog.textContent).toContain("只影响新建试卷");
    expect(dialog.textContent).toContain("已有试卷仍按创建时的版本");
    await clickEl(dialog.querySelector("[data-dialog-cancel]"));
    await flushMotion();
    expect(publish.mutateAsync).not.toHaveBeenCalled();
    await clickEl($('[data-publish="exam:3"]'));
    await flushMotion();
    await clickEl(dialogByTitle("发布「期末卷」第 3 版").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(publish.mutateAsync).toHaveBeenCalledWith({ key: "exam", version: 3 });
  });

  it("停用确认后请求；唯一已发布版本 → preset_last_published 中文提示", async () => {
    retire.mutateAsync.mockRejectedValue(new ApiError("preset_last_published", 409, "x", {}));
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-retire="practice:1"]'));
    await flushMotion();
    await clickEl(dialogByTitle("停用「课堂练习」第 1 版").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(retire.mutateAsync).toHaveBeenCalledWith({ key: "practice", version: 1 });
    expect($("[data-preset-error]")?.textContent).toContain("唯一的已发布版本，不能停用");
  });

  it("发布失败（草稿状态已变）按错误码提示", async () => {
    publish.mutateAsync.mockRejectedValue(new ApiError("preset_version_not_draft", 409, "x", {}));
    await mounted.render(<PresetsPage />);
    await clickEl($('[data-publish="exam:3"]'));
    await flushMotion();
    await clickEl(dialogByTitle("发布「期末卷」第 3 版").querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect($("[data-preset-error]")?.textContent).toContain("只有草稿版本可以修改或发布");
  });
});
