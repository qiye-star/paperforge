// @vitest-environment happy-dom
/**
 * `AnswerImportDialog` 的两个界面契约（docs/rebuild/10 §2.6 的五项修复）：
 *
 * 1. `overwrite` 勾选框**默认关闭**，旁边是「勾选后会覆盖已有的人工修正。默认只填空。」，而且
 *    提交时确实把 `false` 传出去（默认只填空不能只写在文案里）。
 * 2. `unknownNumbers` **逐条列出**——每条一个可搜索下拉框 + 「绑定」按钮。
 * 3. 顶部明说"没有审核门槛"，对未审核文档也能补答案。
 *
 * 组件是纯展示 + 回调（状态与取数在 `UploadPage`），所以不需要 Query/Router，只要 `act`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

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
