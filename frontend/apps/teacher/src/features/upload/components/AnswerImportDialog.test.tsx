// @vitest-environment happy-dom
/**
 * `AnswerImportDialog` 的两个界面契约（docs/rebuild/10 §2.6 的五项修复）：
 *
 * 1. `overwrite` 勾选框**默认关闭**，旁边是「勾选后会覆盖已有的人工修正。默认只填空。」，而且
 *    提交时确实把 `false` 传出去（默认只填空不能只写在文案里）。
 * 2. `unknownNumbers` **逐条列出**——每条一个可搜索下拉框 + 「绑定」按钮。
 * 3. 顶部明说"没有审核门槛"，对未审核文档也能补答案。
 *
 * findings fix round 2 追加的四条不变量：关闭即清空（文件槽与 `overwrite`）、绑定成功把题号从
 * 未匹配列表里摘掉、绑定失败把错误显示出来、题目列表读取失败时提示说实话。
 *
 * 组件是纯展示 + 回调（状态与取数在 `UploadPage`），所以不需要 Query/Router，只要 `act`。唯一例外是
 * 同名拦截那块（docs/rebuild/10f，「查看已有的」是 `<Link>`）——那几条包在 `<MemoryRouter>` 里渲染。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";

import { AnswerImportDialog } from "./AnswerImportDialog";
import type { AnswerImportPipelineResult } from "../lib/runAnswerImportPipeline";
import type { AnswerQuestionOption } from "../lib/answerImportQuestions";

function importResult(over: {
  matchCount: number;
  lowConfidence?: string[];
  unknown: string[];
  missing?: string[];
}): AnswerImportPipelineResult {
  return {
    status: "completed",
    fileName: "答案.pdf",
    sourceDocumentId: "doc-ans",
    importId: "imp-1",
    uploadedPages: 2,
    batchCount: 1,
    stats: {
      importId: "imp-1",
      status: "complete",
      matchCount: over.matchCount,
      lowConfidenceNumbers: over.lowConfidence ?? [],
      unknownNumbers: over.unknown,
      missingNumbers: over.missing ?? [],
    },
    error: null,
    duplicate: null,
  };
}

const OPTIONS: AnswerQuestionOption[] = [
  { id: "q-1", number: "1", sectionLabel: "选择题", stem: "下列正确的是" },
  { id: "q-7", number: "7", sectionLabel: "填空题", stem: "求导的结果是" },
];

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
  vi.clearAllMocks();
});

async function renderDialog(over: Partial<Parameters<typeof AnswerImportDialog>[0]> = {}) {
  const onSubmit = vi.fn();
  const onBind = vi.fn();
  await act(async () => {
    root.render(
      createElement(AnswerImportDialog, {
        open: true,
        targetDocumentId: "doc-1",
        targetDocumentName: "期中试卷.pdf",
        questionOptions: OPTIONS,
        isRunning: false,
        progress: null,
        result: null,
        onClose: () => {},
        onSubmit,
        onBind,
        ...over,
      }),
    );
  });
  return { onSubmit, onBind };
}

/** 给隐藏的 file input 塞一份文件并触发 change（没法用真实选择器）。 */
async function pickFile(name = "答案.pdf"): Promise<void> {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("找不到答案卷 file input");
  Object.defineProperty(input, "files", {
    value: [new File(["ans"], name)],
    configurable: true,
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function submitButton(): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(".answer-import-actions button");
  if (!button) throw new Error("找不到提交按钮");
  return button;
}

describe("overwrite 勾选框（修复项 #3）", () => {
  it("默认关闭，并给出会覆盖人工修正的警告", async () => {
    await renderDialog();
    const checkbox = container.querySelector<HTMLInputElement>(".answer-import-overwrite input");
    expect(checkbox?.checked).toBe(false);
    expect(container.textContent).toContain("勾选后会覆盖已有的人工修正。默认只填空。");
    // 没选文件前不能提交。
    expect(submitButton().disabled).toBe(true);
  });

  it("默认提交 overwrite=false；勾上之后提交 true", async () => {
    const { onSubmit } = await renderDialog();
    await pickFile("答案.pdf");

    await act(async () => {
      submitButton().click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(expect.any(File), false);

    const checkbox = container.querySelector<HTMLInputElement>(".answer-import-overwrite input");
    await act(async () => {
      checkbox?.click();
    });
    expect(checkbox?.checked).toBe(true);

    await act(async () => {
      submitButton().click();
    });
    expect(onSubmit).toHaveBeenLastCalledWith(expect.any(File), true);
  });
});

describe("同名拦截（docs/rebuild/10f §二）", () => {
  const AT_1157 = new Date(2026, 8, 27, 11, 57).toISOString();

  function duplicateResult(status: "complete" | "uploading"): AnswerImportPipelineResult {
    return {
      status: "duplicate_name",
      fileName: "答案.pdf",
      sourceDocumentId: null,
      importId: null,
      uploadedPages: 0,
      batchCount: 0,
      stats: null,
      error: null,
      duplicate: {
        kind: "name",
        existing: { documentId: "doc-old", name: "答案.pdf", status, createdAt: AT_1157 },
        sameNameCount: 2,
      },
    };
  }

  async function renderInRouter(over: Partial<Parameters<typeof AnswerImportDialog>[0]>) {
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        createElement(
          MemoryRouter,
          null,
          createElement(AnswerImportDialog, {
            open: true,
            targetDocumentId: "doc-1",
            targetDocumentName: "期中试卷.pdf",
            questionOptions: OPTIONS,
            isRunning: false,
            progress: null,
            result: null,
            onClose: () => {},
            onSubmit,
            ...over,
          }),
        ),
      );
    });
    return { onSubmit };
  }

  function forceButton(): HTMLButtonElement | undefined {
    return [...container.querySelectorAll<HTMLButtonElement>(".answer-import-duplicate button")].find(
      (button) => button.textContent === "仍然上传",
    );
  }

  it("不是失败：标题 + 说明，「查看已有的」站内链接，「仍然上传」带 allowDuplicate 重新提交同一份文件", async () => {
    const { onSubmit } = await renderInRouter({ result: duplicateResult("complete") });
    await pickFile("答案.pdf");

    const text = container.textContent ?? "";
    expect(text).toContain("该文档已上传");
    expect(text).toContain("《答案.pdf》9月27日 11:57 上传，已入库；同名共 2 份");
    expect(text).not.toContain("导入失败");
    expect(container.querySelector(".answer-import-duplicate a")?.getAttribute("href")).toBe(
      "/documents/doc-old/review",
    );

    await act(async () => {
      forceButton()?.click();
    });
    expect(onSubmit).toHaveBeenCalledWith(expect.any(File), false, { allowDuplicate: true });
  });

  it("已有那份没传完：只给「仍然上传」，没有「查看已有的」", async () => {
    await renderInRouter({ result: duplicateResult("uploading") });
    await pickFile("答案.pdf");

    expect(container.textContent).toContain("同名文档上次没有传完（9月27日 11:57）");
    expect(container.querySelector(".answer-import-duplicate a")).toBeNull();
    expect(forceButton()).toBeDefined();
  });

  it("文件槽里换成了别的文件：不替它放行（不给「仍然上传」）", async () => {
    await renderInRouter({ result: duplicateResult("complete") });
    await pickFile("另一份答案.pdf");
    expect(forceButton()).toBeUndefined();
  });
});

describe("未匹配题号逐条列出（修复项 #5）", () => {
  it("每个题号一行，各带搜索框、题目下拉框与「绑定」", async () => {
    await renderDialog({
      result: importResult({ matchCount: 5, lowConfidence: ["3"], unknown: ["7", "12", "13"], missing: ["9"] }),
    });

    const rows = [...container.querySelectorAll(".answer-import-unknown-row")];
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.querySelector(".answer-import-unknown-number")?.textContent)).toEqual([
      "第 7 题",
      "第 12 题",
      "第 13 题",
    ]);
    for (const row of rows) {
      expect(row.querySelector(".answer-import-search")).not.toBeNull();
      expect(row.querySelector(".answer-import-picker")).not.toBeNull();
      expect(row.querySelector(".answer-import-bind")?.textContent).toBe("绑定");
    }

    // 未选目标题目前「绑定」是禁用的（不能绑定空值）。
    expect((rows[0]!.querySelector(".answer-import-bind") as HTMLButtonElement).disabled).toBe(true);

    const text = container.textContent ?? "";
    expect(text).toContain("已匹配 5 题");
    expect(text).toContain("低置信 1");
    expect(text).toContain("未匹配 3");
    expect(text).toContain("仍缺答案 1");
    expect(text).toContain("低置信题号：3");
    expect(text).toContain("答案卷里仍缺：9");
  });

  it("全部匹配上时不出未匹配区", async () => {
    await renderDialog({ result: importResult({ matchCount: 3, unknown: [] }) });
    expect(container.querySelectorAll(".answer-import-unknown-row")).toHaveLength(0);
    expect(container.textContent).not.toContain("未匹配题号（请人工绑定）");
  });

  it("下拉框里的选项来自本文档的题目（含未审核的）", async () => {
    await renderDialog({ result: importResult({ matchCount: 1, unknown: ["7"] }) });
    const picker = container.querySelector<HTMLSelectElement>(".answer-import-picker");
    const labels = [...(picker?.querySelectorAll("option") ?? [])].map((option) => option.textContent);
    expect(labels[0]).toBe("选择要绑定的题目…");
    expect(labels[1]).toContain("第 1 题");
    expect(labels[2]).toContain("第 7 题");
  });
});

describe("没有审核门槛（修复项 #1）", () => {
  it("顶部明说对未审核文档也能补答案", async () => {
    await renderDialog();
    expect(container.textContent).toContain(
      "对尚未审核的文档也可以补答案——先入库、后补答案是支持的流程，没有审核门槛。",
    );
    expect(container.textContent).toContain("目标试卷：期中试卷.pdf");
  });

  it("open=false 时不渲染", async () => {
    await renderDialog({ open: false });
    expect(container.querySelector(".answer-import-dialog")).toBeNull();
  });
});

describe("关闭即清空（findings fix round 2，Critical）", () => {
  it("为另一份文档重新打开时，文件槽为空、overwrite 关闭、提交禁用", async () => {
    // 第一份文档：选好答案卷并勾上覆盖。
    await renderDialog({ targetDocumentId: "doc-1", targetDocumentName: "期中试卷.pdf" });
    await pickFile("期中-答案.pdf");
    const checkbox = container.querySelector<HTMLInputElement>(".answer-import-overwrite input");
    await act(async () => {
      checkbox?.click();
    });
    expect(checkbox?.checked).toBe(true);
    expect(submitButton().disabled).toBe(false);

    // 关闭——元素不卸载（和真实页面一样，root 一直是同一个）。
    await renderDialog({ open: false });
    expect(container.querySelector(".answer-import-dialog")).toBeNull();

    // 为另一份文档重新打开：不能还留着上一份文档的答案 PDF 与覆盖勾选。
    await renderDialog({ targetDocumentId: "doc-2", targetDocumentName: "期末试卷.pdf" });

    expect(container.textContent).toContain("目标试卷：期末试卷.pdf");
    expect(container.textContent).toContain("选择答案卷 PDF（最多 80 页、60 MB）");
    expect(container.textContent).not.toContain("期中-答案.pdf");

    const reopened = container.querySelector<HTMLInputElement>(".answer-import-overwrite input");
    expect(reopened?.checked).toBe(false);
    expect(submitButton().disabled).toBe(true);
  });
});

describe("绑定结果（findings fix round 2，finding #4）", () => {
  it("点「绑定」把（题号, 目标题目 id）交给页面", async () => {
    const { onBind } = await renderDialog({ result: importResult({ matchCount: 4, unknown: ["7"] }) });

    const picker = container.querySelector<HTMLSelectElement>(".answer-import-picker");
    await act(async () => {
      if (picker) {
        picker.value = "q-7";
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    const bind = container.querySelector<HTMLButtonElement>(".answer-import-bind");
    expect(bind?.disabled).toBe(false);
    await act(async () => {
      bind?.click();
    });

    expect(onBind).toHaveBeenCalledWith("7", "q-7");
  });

  it("已成功绑定的题号从列表消失，「未匹配 N」同步减少", async () => {
    await renderDialog({
      result: importResult({ matchCount: 4, unknown: ["7", "12"] }),
      boundNumbers: ["7"],
    });

    const rows = [...container.querySelectorAll(".answer-import-unknown-row")];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector(".answer-import-unknown-number")?.textContent).toBe("第 12 题");
    expect(container.textContent).toContain("未匹配 1");
  });

  it("绑定失败时把错误显示出来（不再静默）", async () => {
    await renderDialog({
      result: importResult({ matchCount: 4, unknown: ["7"] }),
      bindError: "题号 7 已经绑定过",
    });

    const alert = container.querySelector(".answer-import-unknown .answer-import-error[role='alert']");
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("题号 7 已经绑定过");
  });
});

describe("题目列表读取失败（findings fix round 2，finding #5）", () => {
  it("未匹配区提示读取失败，不再承诺可以选择", async () => {
    await renderDialog({
      result: importResult({ matchCount: 0, unknown: ["7"] }),
      optionsError: true,
    });

    const hint = container.querySelector(".answer-import-unknown-hint");
    expect(hint?.textContent).toContain("读取本文档的题目失败");
    expect(container.textContent).not.toContain("为每一条选择一个目标题目后点「绑定」。");
  });
});
