/**
 * 上传选择的两个纯决策（T13）——`applyPairChoice` 与 `resolveResumedDocumentId`。
 *
 * 都不需要 DOM：配对检测用 `@jianti/domain` 的真实 `detectPaperAnswerPairs`（经
 * `usePairDetection` 的纯函数 `detectSelectionPairs`）跑出来，而不是手搓一个 `PairDetection`
 * 字面量——这样断言的"哪份是试卷、哪份是答案"就是规格里那条标记顺序的真实结论。
 */
import { describe, expect, it } from "vitest";

import { detectSelectionPairs } from "../hooks/usePairDetection";
import {
  DEFAULT_PAIR_CHOICE,
  applyPairChoice,
  resolveResumedDocumentId,
} from "./fileSelection";

/** 夹在配对组之间的文件（无角色标记）——用来钉死"unpaired 永远保留"。 */
const NAMES = ["期中试卷.pdf", "期中答案.pdf", "独立练习.pdf"];
const detection = detectSelectionPairs(NAMES);

function names(files: readonly { name: string }[]): string[] {
  return files.map((file) => file.name);
}

const files = NAMES.map((name) => ({ name }));

describe("DEFAULT_PAIR_CHOICE", () => {
  it("默认是「只导入答案卷」（规格 §1.3b 的 ● 项）", () => {
    expect(DEFAULT_PAIR_CHOICE).toBe("answers");
  });
});

describe("applyPairChoice", () => {
  it("先确认检测本身认得这两个角色（否则下面的断言等于没测）", () => {
    expect(detection.groups).toEqual([
      { stem: "期中", paper: "期中试卷.pdf", answer: "期中答案.pdf" },
    ]);
    expect(detection.unpaired).toEqual(["独立练习.pdf"]);
    expect(detection.hasPairs).toBe(true);
  });

  it("answers：配对组里只留答案卷，unpaired 照旧保留", () => {
    expect(names(applyPairChoice(files, detection, "answers"))).toEqual([
      "期中答案.pdf",
      "独立练习.pdf",
    ]);
  });

  it("papers：配对组里只留试卷", () => {
    expect(names(applyPairChoice(files, detection, "papers"))).toEqual([
      "期中试卷.pdf",
      "独立练习.pdf",
    ]);
  });

  it("both：原样返回（顺序也不变）", () => {
    expect(names(applyPairChoice(files, detection, "both"))).toEqual(NAMES);
  });

  it("没有配对组时原样返回，不因为选择而吞文件", () => {
    const none = detectSelectionPairs(["a.pdf", "b.pdf"]);
    expect(none.hasPairs).toBe(false);
    expect(names(applyPairChoice(files, none, "answers"))).toEqual(NAMES);
  });

  it("不改输入数组（返回新数组）", () => {
    const input = [...files];
    const output = applyPairChoice(input, detection, "both");
    expect(output).not.toBe(input);
  });
});

describe("resolveResumedDocumentId", () => {
  it("文档在可见集合里就返回它（供队列高亮）", () => {
    expect(resolveResumedDocumentId("doc-1", new Set(["doc-1", "doc-2"]))).toBe("doc-1");
  });

  it("不在可见集合里返回 null——页面只是正常打开拖拽区，不额外报错", () => {
    expect(resolveResumedDocumentId("doc-9", new Set(["doc-1"]))).toBeNull();
  });

  it("没有 ?resume= 参数（null/undefined/空串）时返回 null", () => {
    expect(resolveResumedDocumentId(null, new Set(["doc-1"]))).toBeNull();
    expect(resolveResumedDocumentId(undefined, new Set(["doc-1"]))).toBeNull();
    expect(resolveResumedDocumentId("", new Set(["doc-1"]))).toBeNull();
  });
});
