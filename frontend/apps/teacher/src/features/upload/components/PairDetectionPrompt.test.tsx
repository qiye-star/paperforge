// @vitest-environment happy-dom
/**
 * `PairDetectionPrompt` 的两条硬要求（docs/rebuild/10 §1.3b）：
 *
 * 1. 文案**逐字**——规格那段是验收项，不是"意思到了就行"。这里用整段 `textContent` 全等断言，
 *    任何改动（哪怕只多一个空格、换个标点）都会红。
 * 2. 默认选中「只导入答案卷（推荐）」——且它是三项里的第一项。
 *
 * 断言的是渲染出来的文字与 `checked`，不是组件内部结构（没有 testing-library，用
 * `react-dom/client` + `act`，与 `src/sseHooks.test.ts` 同一套机制）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PAIR_CHOICE_OPTIONS, PairDetectionPrompt } from "./PairDetectionPrompt";
import { DEFAULT_PAIR_CHOICE } from "../lib/fileSelection";
import { detectSelectionPairs } from "../hooks/usePairDetection";

/// §1.3b 的原文：三行选项 + 两行说明。逐字比对，不拆成零散 `toContain`。
const SPEC_COPY = [
  "检测到 1 组配对文件（试卷 / 答案）。",
  "答案卷通常包含试卷的全部题目，另有答案与解析。",
  "只导入答案卷（推荐）",
  "只导入试卷",
  "两份都导入（题库会出现重复题）",
].join("");

const GROUPS = detectSelectionPairs(["期中试卷.pdf", "期中答案.pdf"]).groups;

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

async function renderPrompt(choice: typeof DEFAULT_PAIR_CHOICE): Promise<() => void> {
  const onChoiceChange = vi.fn();
  await act(async () => {
    root.render(
      createElement(PairDetectionPrompt, {
        groups: GROUPS,
        choice,
        onChoiceChange,
      }),
    );
  });
  return () => onChoiceChange;
}

describe("PairDetectionPrompt 的文案", () => {
  it("整段文字与 §1.3b 逐字一致（含组数）", async () => {
    await renderPrompt(DEFAULT_PAIR_CHOICE);
    const section = container.querySelector(".upload-pair-prompt");
    expect(section?.textContent).toBe(SPEC_COPY);
  });

  it("三项选项的顺序与规格一致", async () => {
    await renderPrompt(DEFAULT_PAIR_CHOICE);
    const labels = [...container.querySelectorAll(".upload-pair-prompt-option span")].map(
      (node) => node.textContent,
    );
    expect(labels).toEqual(PAIR_CHOICE_OPTIONS.map((option) => option.label));
  });
});

describe("PairDetectionPrompt 的默认选中", () => {
  it("默认选中「只导入答案卷（推荐）」，且它是第一项", async () => {
    await renderPrompt(DEFAULT_PAIR_CHOICE);
    const inputs = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];

    expect(inputs.map((input) => input.value)).toEqual(["answers", "papers", "both"]);
    expect(inputs[0]!.checked).toBe(true);
    expect(inputs[1]!.checked).toBe(false);
    expect(inputs[2]!.checked).toBe(false);

    // 「已选」样式也只落在第一项上。
    const options = [...container.querySelectorAll(".upload-pair-prompt-option")];
    expect(options[0]!.className).toContain("selected");
    expect(options[1]!.className).not.toContain("selected");
  });

  it("选了别的项时高亮跟着走（选中的判定是受控的，不是组件内部状态）", async () => {
    await renderPrompt("papers");
    const options = [...container.querySelectorAll(".upload-pair-prompt-option")];
    expect(options[0]!.className).not.toContain("selected");
    expect(options[1]!.className).toContain("selected");
    const inputs = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(inputs[1]!.checked).toBe(true);
  });
});
