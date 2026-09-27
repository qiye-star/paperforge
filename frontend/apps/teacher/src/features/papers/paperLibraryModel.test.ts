import { describe, expect, it } from "vitest";

import { makeFolder, makeSummary } from "./libraryFixtures";
import {
  childFolders,
  effectiveFolder,
  folderPath,
  folderSubtreeIds,
  formatUpdatedAt,
  visiblePapers,
} from "./paperLibraryModel";

const folders = [
  makeFolder({ id: "f-g9", name: "九年级上", parentId: null }),
  makeFolder({ id: "f-unit", name: "单元测试", parentId: "f-g9" }),
  makeFolder({ id: "f-mid", name: "期中复习", parentId: "f-g9" }),
  makeFolder({ id: "f-deep", name: "第三章", parentId: "f-unit" }),
  makeFolder({ id: "f-special", name: "专项练习", parentId: null }),
];

const papers = [
  makeSummary({ id: "p-a", title: "方程与不等式周测", folderId: "f-unit", questionCount: 10, updatedAt: "2026-09-24T08:00:00Z" }),
  makeSummary({ id: "p-b", title: "九年级数学期中复习卷", folderId: "f-mid", questionCount: 20, updatedAt: "2026-09-26T08:00:00Z" }),
  makeSummary({ id: "p-c", title: "开学摸底", subject: "英语", folderId: null, questionCount: 20, updatedAt: "2026-09-02T08:00:00Z" }),
  makeSummary({ id: "p-d", title: "阅读专练", subtitle: "文言文", subject: "语文", folderId: "f-special", questionCount: 8, updatedAt: "2026-09-22T08:00:00Z" }),
];

const base = { folder: "all", q: "", sort: "updated" } as const;
const ids = (list: { id: string }[]) => list.map((item) => item.id);

describe("folderPath", () => {
  it("从根到自己，用「 / 」连接", () => {
    expect(folderPath("f-deep", folders)).toBe("九年级上 / 单元测试 / 第三章");
    expect(folderPath("f-special", folders)).toBe("专项练习");
  });

  it("null 与未知 id 给空串", () => {
    expect(folderPath(null, folders)).toBe("");
    expect(folderPath("nope", folders)).toBe("");
  });

  it("父链成环时不死循环", () => {
    const loop = [makeFolder({ id: "x", name: "甲", parentId: "y" }), makeFolder({ id: "y", name: "乙", parentId: "x" })];
    expect(folderPath("x", loop)).toBe("乙 / 甲");
  });
});

describe("childFolders", () => {
  it("直属子文件夹，按名称 zh-CN 排序", () => {
    expect(ids(childFolders(null, folders))).toEqual(["f-g9", "f-special"]); // 九（jiu）< 专（zhuan）
    expect(ids(childFolders("f-g9", folders))).toEqual(["f-unit", "f-mid"]); // 单（dan）< 期（qi）
    expect(childFolders("f-deep", folders)).toEqual([]);
  });
});

describe("folderSubtreeIds", () => {
  it("自身与全部子孙", () => {
    expect([...folderSubtreeIds("f-g9", folders)].sort()).toEqual(["f-deep", "f-g9", "f-mid", "f-unit"]);
    expect([...folderSubtreeIds("f-special", folders)]).toEqual(["f-special"]);
  });

  it("带环时不死循环", () => {
    const loop = [makeFolder({ id: "x", parentId: "y" }), makeFolder({ id: "y", parentId: "x" })];
    expect([...folderSubtreeIds("x", loop)].sort()).toEqual(["x", "y"]);
  });
});

describe("effectiveFolder", () => {
  it("未知文件夹 id 回落 all；all / root / 已知 id 原样", () => {
    expect(effectiveFolder("nope", folders)).toBe("all");
    expect(effectiveFolder("root", folders)).toBe("root");
    expect(effectiveFolder("all", folders)).toBe("all");
    expect(effectiveFolder("f-mid", folders)).toBe("f-mid");
  });
});

describe("visiblePapers", () => {
  it("全部试卷 + 最近修改：updatedAt 降序", () => {
    expect(ids(visiblePapers(papers, folders, base))).toEqual(["p-b", "p-a", "p-d", "p-c"]);
  });

  it("根目录视图只要 folderId === null", () => {
    expect(ids(visiblePapers(papers, folders, { ...base, folder: "root" }))).toEqual(["p-c"]);
  });

  it("指定文件夹只要直属（不含子孙文件夹里的卷）", () => {
    expect(ids(visiblePapers(papers, folders, { ...base, folder: "f-g9" }))).toEqual([]);
    expect(ids(visiblePapers(papers, folders, { ...base, folder: "f-unit" }))).toEqual(["p-a"]);
  });

  it("未知文件夹 id 回落全部试卷", () => {
    expect(ids(visiblePapers(papers, folders, { ...base, folder: "nope" }))).toHaveLength(4);
  });

  it("有检索词时全局检索（忽略当前文件夹），命中文件夹路径", () => {
    // 「九年级上」只出现在文件夹路径里（p-a、p-b 都在它的子文件夹下），p-b 的标题也含「九年级」。
    expect(ids(visiblePapers(papers, folders, { ...base, folder: "root", q: "九年级上" }))).toEqual(["p-b", "p-a"]);
    expect(ids(visiblePapers(papers, folders, { ...base, q: "单元测试" }))).toEqual(["p-a"]);
  });

  it("检索覆盖标题、副标题、学科，大小写不敏感、首尾空白忽略", () => {
    expect(ids(visiblePapers(papers, folders, { ...base, q: "文言文" }))).toEqual(["p-d"]);
    expect(ids(visiblePapers(papers, folders, { ...base, q: " 英语 " }))).toEqual(["p-c"]);
    const latin = [makeSummary({ id: "p-x", title: "Unit Test" })];
    expect(ids(visiblePapers(latin, [], { ...base, q: "unit" }))).toEqual(["p-x"]);
  });

  it("按名称：localeCompare zh-CN", () => {
    const expected = [...papers]
      .sort((left, right) => left.title.localeCompare(right.title, "zh-CN"))
      .map((paper) => paper.id);
    expect(ids(visiblePapers(papers, folders, { ...base, sort: "name" }))).toEqual(expected);
  });

  it("按题数降序，同题数按修改时间降序", () => {
    expect(ids(visiblePapers(papers, folders, { ...base, sort: "questions" }))).toEqual(["p-b", "p-c", "p-a", "p-d"]);
  });

  it("不改入参数组", () => {
    const copy = [...papers];
    visiblePapers(papers, folders, { ...base, sort: "name" });
    expect(papers).toEqual(copy);
  });
});

describe("formatUpdatedAt", () => {
  const now = new Date(2026, 8, 28, 15, 0);

  it("今天：今天 HH:mm", () => {
    expect(formatUpdatedAt(new Date(2026, 8, 28, 9, 5).toISOString(), now)).toBe("今天 09:05");
  });

  it("其他日子：M月D日", () => {
    expect(formatUpdatedAt(new Date(2026, 8, 2, 23, 59).toISOString(), now)).toBe("9月2日");
    expect(formatUpdatedAt(new Date(2025, 11, 31, 8, 0).toISOString(), now)).toBe("12月31日");
  });

  it("解析不了给空串", () => {
    expect(formatUpdatedAt("not-a-date", now)).toBe("");
  });
});
