// @vitest-environment happy-dom
/**
 * `ReviewStatusBar` 的模式/文案契约（docs/plan/10 §3.8、docs/rebuild/10 §2.4b、验收 15/16）。
 *
 * 钉三件事：
 *
 * 1. **规格文案原样渲染**：`文档类型：含答案` / `解析模式：双路（文字层 + 视觉）`，统计行严格
 *    按 mock 的格式 `68 题 · 自动入库 44 · 待审 24（冲突 6 · 仅视觉 15 · 仅文字 3）`。
 * 2. **两个追加说明**：`questions_only` → 「本文档无答案，答案与解析字段已豁免校验」；
 *    整卷 `vision_single` → 「未检测到可用文字层，已降级为纯视觉识别，全部题目需人工确认」且
 *    解析模式读作「纯视觉」。
 * 3. **缩放 ±8（55~120）派发 `SET_ZOOM`；批量采纳先确认再派发一条 `ADOPT_ALL`，且不发请求**。
 *    09c：两路批量采纳收进「采纳全部…」按钮的小菜单——先点开菜单再点 `[data-batch-adopt]`；确认框是
 *    `useConfirm` 的「采纳全部」对话框。组件拆成 `ReviewStatusMeta` + `ReviewStatusActions`，这里两个一起挂。
 * 4. **「更多」菜单的两处门槛**：`导入答案` **没有**"已入库 > 0"这条客户端门槛（规格里没有）；
 *    `全部标记为已入库` 有待入库题才可点，点了只回调、不发请求（批量落库是 T18 的编排）。
 *
 * 解析模式靠 `stats.visionSingleCount === stats.questionCount` 判定（与同一行的「仅视觉」数字
 * 同源），所以用例直接构造 stats——不需要题目夹具。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, Fragment, type Dispatch, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { domMax } from "motion/react";
import { UiProviders } from "@jianti/ui";
import { cancelIn, confirmIn, dialogByTitle } from "@jianti/ui/test-utils";

import { ReviewStatusActions, ReviewStatusMeta } from "./ReviewStatusBar";
import type { ReviewAction, ReviewDocument, ReviewStats } from "./reviewMachine";

function doc(contentKind: ReviewDocument["contentKind"]): ReviewDocument {
  return {
    contentKind,
    error: null,
    grade: "高三",
    id: "doc-1",
    mimeType: "application/pdf",
    name: "2020年数学.pdf",
    pageCount: 8,
    sourceExamType: "一模",
    sourceRegion: "北京",
    sourceSchool: "某某中学",
    sourceTextbook: "人教版",
    sourceYear: 2020,
    status: "reviewing",
    subject: "数学",
  };
}

/** 规格 §2.4b mock 的那组数字（68 题 · 自动入库 44 · 待审 24（冲突 6 · 仅视觉 15 · 仅文字 3））。 */
function stats(overrides: Partial<ReviewStats> = {}): ReviewStats {
  return {
    autoIngestCount: 44,
    conflictCount: 6,
    pendingCount: 24,
    questionCount: 68,
    textOnlyCount: 3,
    visionOnlyCount: 15,
    visionSingleCount: 0,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function withUi(node: ReactNode) {
  return createElement(UiProviders, { motionFeatures: domMax, children: node });
}

/** 点开「采纳全部…」菜单，再点其中一项。 */
async function clickBatchAdopt(source: "text" | "vision") {
  await act(async () => {
    container.querySelector<HTMLButtonElement>("[data-batch-adopt-menu]")!.click();
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>(`[role="menu"] [data-batch-adopt="${source}"]`)!.click();
  });
}

async function render(
  documentFixture: ReviewDocument,
  statsFixture: ReviewStats,
  extra: Partial<{
    zoom: number;
    dispatch: (action: unknown) => void;
    busy: boolean;
    unapprovedCount: number;
    onApproveAll: () => void;
  }> = {},
) {
  const dispatch = extra.dispatch ?? vi.fn();
  await act(async () => {
    root.render(
      withUi(
        createElement(
          Fragment,
          null,
          createElement(ReviewStatusMeta, { document: documentFixture, stats: statsFixture }),
          createElement(ReviewStatusActions, {
        zoom: extra.zoom ?? 82,
        dispatch: dispatch as Dispatch<ReviewAction>,
        onImportAnswers: vi.fn(),
        onOpenDocumentDetails: vi.fn(),
        onRemoveAllFromBank: vi.fn(),
        onApproveAll: extra.onApproveAll ?? vi.fn(),
        busy: extra.busy,
        unapprovedCount: extra.unapprovedCount,
          }),
        ),
      ),
    );
  });
  return dispatch;
}

/** 「更多」菜单里按可见文字找按钮。 */
function menuButton(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>(".review-more-menu button")).find(
    (item) => (item.textContent ?? "").includes(text),
  );
  if (!button) throw new Error(`找不到「更多」菜单按钮：${text}`);
  return button;
}

describe("ReviewStatusMeta / ReviewStatusActions", () => {
  it("含答案 + 双路：文案与统计行严格按规格渲染", async () => {
    await render(doc("with_answers"), stats());

    expect(container.querySelector(".status-doc-kind")!.textContent).toBe("文档类型：含答案");
    expect(container.querySelector(".status-parse-mode")!.textContent).toBe(
      "解析模式：双路（文字层 + 视觉）",
    );
    expect(container.querySelector(".review-status-stats")!.textContent).toBe(
      "68 题 · 自动入库 44 · 待审 24（冲突 6 · 仅视觉 15 · 仅文字 3）",
    );
    // 含答案的文档两个追加说明都不出现。
    expect(container.querySelector(".status-answer-exempt")).toBeNull();
    expect(container.querySelector(".status-vision-degraded")).toBeNull();
  });

  it("questions_only：追加「答案与解析字段已豁免校验」", async () => {
    await render(doc("questions_only"), stats({ questionCount: 3, autoIngestCount: 0, pendingCount: 3 }));

    expect(container.querySelector(".status-doc-kind")!.textContent).toBe("文档类型：无答案");
    const note = container.querySelector(".status-answer-exempt")!;
    expect(note.textContent).toBe("本文档无答案，答案与解析字段已豁免校验");
  });

  it("整卷 vision_single：解析模式读作纯视觉，并说明已降级需人工确认", async () => {
    await render(
      doc("with_answers"),
      stats({ questionCount: 3, visionSingleCount: 3, visionOnlyCount: 0, textOnlyCount: 0 }),
    );

    expect(container.querySelector(".status-parse-mode")!.textContent).toBe("解析模式：纯视觉");
    const note = container.querySelector(".status-vision-degraded")!;
    expect(note.textContent).toBe("未检测到可用文字层，已降级为纯视觉识别，全部题目需人工确认");
  });

  it("缩放按钮按 ±8 派发 SET_ZOOM，并在边界禁用", async () => {
    const dispatch = await render(doc("with_answers"), stats(), { zoom: 82 });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="缩小原卷"]')!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_ZOOM", zoom: 74 });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="放大原卷"]')!.click();
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_ZOOM", zoom: 90 });

    // 55 / 120 是硬边界：到了就禁用。
    await render(doc("with_answers"), stats(), { zoom: 55, dispatch });
    expect(container.querySelector<HTMLButtonElement>('[aria-label="缩小原卷"]')!.disabled).toBe(true);
    await render(doc("with_answers"), stats(), { zoom: 120, dispatch });
    expect(container.querySelector<HTMLButtonElement>('[aria-label="放大原卷"]')!.disabled).toBe(true);
  });

  it("批量采纳：先确认，确认后派发一条 ADOPT_ALL，且不发任何网络请求", async () => {
    const dispatch = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await render(doc("with_answers"), stats(), { dispatch });

    await clickBatchAdopt("text");
    expect(dialogByTitle("采纳全部").textContent).toContain("将本卷所有未处理的差异字段统一采纳「文字层」的取值？");
    await cancelIn("采纳全部");
    expect(dispatch).not.toHaveBeenCalled();

    await clickBatchAdopt("vision");
    await confirmIn("采纳全部");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "ADOPT_ALL", source: "vision" });
    // 批量落库是 T18 的保存编排，这里不逐题发请求。
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("「采纳全部…」菜单：打开时焦点在第一项，↑↓ 在两项间走且不外漏，Esc 收起并还焦点；忙碌时两项禁用", async () => {
    await render(doc("with_answers"), stats());
    const trigger = container.querySelector<HTMLButtonElement>("[data-batch-adopt-menu]")!;
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const item = (source: string) => container.querySelector<HTMLButtonElement>(`[role="menu"] [data-batch-adopt="${source}"]`)!;
    expect(document.activeElement).toBe(item("text"));

    const press = async (key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => {
        document.activeElement!.dispatchEvent(event);
      });
      return event;
    };
    const down = await press("ArrowDown");
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(item("vision"));
    await press("ArrowDown");
    expect(document.activeElement).toBe(item("text"));
    await press("ArrowUp");
    expect(document.activeElement).toBe(item("vision"));

    await press("Escape");
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 菜单开着时进入忙碌态：两项都禁用。
    await act(async () => {
      trigger.click();
    });
    await render(doc("with_answers"), stats(), { busy: true });
    expect(item("text").disabled).toBe(true);
    expect(item("vision").disabled).toBe(true);
  });

  it("「导入答案」不再以已入库题目数为门槛（0 道入库也能点）", async () => {
    await render(doc("with_answers"), stats({ autoIngestCount: 0 }), { unapprovedCount: 68 });

    // 旧实现的客户端门槛（已入库 > 0）已删除：没有这条要求，且服务端本就按节给出候选题。
    expect(menuButton("导入答案").disabled).toBe(false);
  });

  it("「全部标记为已入库」：有待入库题时可点并回调；为 0 时置灰", async () => {
    const onApproveAll = vi.fn();
    await render(doc("with_answers"), stats(), { unapprovedCount: 3, onApproveAll });

    const entry = menuButton("全部标记为已入库");
    expect(entry.disabled).toBe(false);
    expect(entry.textContent).toContain("把当前 3 道尚未入库的题一次入库");
    await act(async () => {
      entry.click();
    });
    expect(onApproveAll).toHaveBeenCalledTimes(1);

    // 全部已入库 → 没有可入库的题，入口禁用（点了也是空请求）。
    await render(doc("with_answers"), stats(), { unapprovedCount: 0, onApproveAll });
    const disabled = menuButton("全部标记为已入库");
    expect(disabled.disabled).toBe(true);
    expect(disabled.textContent).toContain("没有待入库的题目");
  });
});

describe("ReviewStatusBar · 10e 视图菜单", () => {
  async function renderWithViewMenu(showConnectors: boolean, onToggleConnectors?: (next: boolean) => void) {
    await act(async () => {
      root.render(
        withUi(
          createElement(ReviewStatusActions, {
          zoom: 82,
          dispatch: vi.fn() as Dispatch<ReviewAction>,
          onImportAnswers: vi.fn(),
          onOpenDocumentDetails: vi.fn(),
          onRemoveAllFromBank: vi.fn(),
          onApproveAll: vi.fn(),
          showConnectors,
          onToggleConnectors,
          }),
        ),
      );
    });
  }

  it("「视图」菜单里的「显示连线」勾选框反映当前值，切换回调新值", async () => {
    const onToggle = vi.fn();
    await renderWithViewMenu(true, onToggle);
    const menu = container.querySelector<HTMLElement>("[data-view-menu]")!;
    expect(menu.querySelector("summary")!.textContent).toContain("视图");
    const checkbox = menu.querySelector<HTMLInputElement>("[data-view-connectors]")!;
    expect(checkbox.checked).toBe(true);
    expect(menu.textContent).toContain("显示连线");
    await act(async () => {
      checkbox.click();
    });
    expect(onToggle).toHaveBeenCalledWith(false);
  });

  it("不传切换回调就不渲染视图菜单（旧调用点不受影响）", async () => {
    await renderWithViewMenu(true);
    expect(container.querySelector("[data-view-menu]")).toBeNull();
  });
});
