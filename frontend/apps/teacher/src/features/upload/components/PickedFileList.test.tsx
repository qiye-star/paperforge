// @vitest-environment happy-dom
/** 09c §6.4 选中文件清单：计数按跳过数算、每行页数 / 跳过 / 页数未知、移除与清空各自回调。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clickEl, createUiMount, type UiMounted } from "@jianti/ui/test-utils";

import { PickedFileList, type PickedFileListProps } from "./PickedFileList";

const PAPER = new File(["a"], "试卷.pdf");
const ANSWER = new File(["b"], "试卷答案.pdf");
const BROKEN = new File(["c"], "坏卷.pdf");

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
});

async function renderList(over: Partial<PickedFileListProps> = {}) {
  const onRemove = vi.fn();
  const onClear = vi.fn();
  await mounted.render(
    <PickedFileList
      files={[PAPER, ANSWER, BROKEN]}
      skippedNames={new Set()}
      filteredByPair={false}
      pageCounts={new Map()}
      onRemove={onRemove}
      onClear={onClear}
      {...over}
    />,
  );
  return { onRemove, onClear };
}

describe("PickedFileList", () => {
  it("「已选择 N 个文件」按跳过数计算；配对时带「（已按配对选择过滤）」", async () => {
    await renderList();
    expect(mounted.container.querySelector(".picked-head")?.textContent).toContain("已选择 3 个文件清空");
    await renderList({ skippedNames: new Set(["试卷.pdf"]), filteredByPair: true });
    expect(mounted.container.querySelector(".picked-head span")?.textContent).toBe("已选择 2 个文件（已按配对选择过滤）");
  });

  it("跳过的行显示「按配对跳过」，读到页数显示「8 页」，读不了显示「页数未知」，还没读完是「读取页数…」", async () => {
    await renderList({
      files: [PAPER, ANSWER, BROKEN, new File(["d"], "新卷.pdf")],
      skippedNames: new Set(["试卷.pdf"]),
      pageCounts: new Map<File, number | "error">([[PAPER, 4], [ANSWER, 8], [BROKEN, "error"]]),
    });
    const rows = [...mounted.container.querySelectorAll(".picked-list li")];
    expect(rows.map((row) => row.querySelector("small")?.textContent)).toEqual(["按配对跳过", "8 页", "页数未知", "读取页数…"]);
    expect(rows[0]!.className).toContain("skipped");
  });

  it("× 回调文件名，「清空」回调清空", async () => {
    const { onRemove, onClear } = await renderList();
    await clickEl(mounted.container.querySelector('[aria-label="移除 试卷答案.pdf"]'));
    expect(onRemove).toHaveBeenCalledWith("试卷答案.pdf");
    const clear = [...mounted.container.querySelectorAll("button")].find((button) => button.textContent === "清空");
    await clickEl(clear);
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
