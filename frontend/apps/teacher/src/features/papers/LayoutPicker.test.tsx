// @vitest-environment happy-dom
/**
 * 「版式预设」下拉（Task 12，R21/R22）——Approach A：mock 模板列表与删除 hook。
 * 「预设」四项 +「我的模板」（按试卷学科 / 学段取）；选中回调；模板行尾「删除」确认后才删。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmIn, dialogByTitle, flushMotion, queryDialog } from "@jianti/ui/test-utils";

import { buttonByText, click, createMount, type Mounted } from "../settings/shared/domTestUtils";
import { LayoutPicker } from "./LayoutPicker";
import { makeSettings } from "./paperFixtures";

const TEMPLATE = {
  id: "t-1",
  name: "周测模板",
  subject: "数学",
  stage: "middle" as const,
  presetKey: "classroom_quiz" as const,
  adjustables: { columns: 1 as const, showCandidateInfo: true, notice: "", sections: makeSettings().sections },
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
};

const h = vi.hoisted(() => ({ listArgs: [] as unknown[][], remove: vi.fn() }));

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    usePaperTemplates: (...args: unknown[]) => {
      h.listArgs.push(args);
      return { data: [TEMPLATE] };
    },
    useDeletePaperTemplate: () => ({
      isPending: false,
      mutate: (id: string, options: { onSuccess?: () => void }) => {
        h.remove(id);
        options.onSuccess?.();
      },
    }),
  };
});

let mounted: Mounted;
let onPickPreset: ReturnType<typeof vi.fn>;
let onPickTemplate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mounted = createMount();
  h.listArgs = [];
  h.remove.mockReset();
  onPickPreset = vi.fn();
  onPickTemplate = vi.fn();
});

afterEach(async () => {
  await mounted.unmount();
});

async function renderPicker() {
  await mounted.render(
    <LayoutPicker
      subject="数学"
      stage="middle"
      presetKey="zhongkao_math"
      templateName={null}
      onPickPreset={onPickPreset}
      onPickTemplate={onPickTemplate}
    />,
  );
  await click(mounted.container.querySelector(".pb-layout-trigger"));
}

function menu(): HTMLElement {
  return mounted.container.querySelector<HTMLElement>(".pb-layout-menu")!;
}

describe("LayoutPicker", () => {
  it("四个预设 +「我的模板」；模板按试卷学科学段取；当前预设打勾", async () => {
    await renderPicker();
    expect(h.listArgs[0]).toEqual(["数学", "middle"]);
    const items = [...menu().querySelectorAll(".pb-layout-item")].map((el) => el.textContent);
    expect(items).toEqual(["中考数学", "高考数学", "日常作业", "课堂测试", "周测模板"]);
    expect(menu().querySelector('[aria-checked="true"]')?.textContent).toBe("中考数学");
  });

  it("选预设 / 选模板回调并收起", async () => {
    await renderPicker();
    await click(buttonByText(menu(), "课堂测试"));
    expect(onPickPreset).toHaveBeenCalledWith("classroom_quiz");
    expect(mounted.container.querySelector(".pb-layout-menu")).toBeNull();

    await click(mounted.container.querySelector(".pb-layout-trigger"));
    await click(buttonByText(menu(), "周测模板"));
    expect(onPickTemplate).toHaveBeenCalledWith(TEMPLATE);
  });

  it("模板「删除」确认后才删", async () => {
    await renderPicker();
    await click(buttonByText(menu(), "删除"));
    expect(h.remove).not.toHaveBeenCalled();
    // 09c：确认框换成 `@jianti/ui` 的 ConfirmDialog（role=alertdialog，确认键 data-dialog-confirm，关闭有离场动画）。
    const dialog = dialogByTitle("删除模板");
    expect(dialog.textContent).toContain("删除模板「周测模板」？");
    await confirmIn("删除模板");
    expect(h.remove).toHaveBeenCalledWith("t-1");
    await flushMotion();
    expect(queryDialog("删除模板")).toBeNull();
  });
});
