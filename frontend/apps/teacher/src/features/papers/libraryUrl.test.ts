import { describe, expect, it } from "vitest";

import { DEFAULT_LIBRARY_STATE, parseLibraryUrl, toLibraryParams, type LibraryState } from "./libraryUrl";

describe("parseLibraryUrl", () => {
  it("空地址 = 默认值：全部试卷、无检索词、最近修改、列表、未选中", () => {
    expect(parseLibraryUrl(new URLSearchParams())).toEqual({
      folder: "all",
      q: "",
      sort: "updated",
      view: "list",
      paper: null,
    });
    expect(DEFAULT_LIBRARY_STATE).toEqual(parseLibraryUrl(new URLSearchParams()));
  });

  it("读出每个参数", () => {
    const state = parseLibraryUrl(new URLSearchParams("folder=f-1&q=期中&sort=name&view=grid&paper=p-9"));
    expect(state).toEqual({ folder: "f-1", q: "期中", sort: "name", view: "grid", paper: "p-9" });
  });

  it("folder=root 是根目录视图；空的 folder / paper 当没给", () => {
    expect(parseLibraryUrl(new URLSearchParams("folder=root")).folder).toBe("root");
    const state = parseLibraryUrl(new URLSearchParams("folder=&paper="));
    expect(state.folder).toBe("all");
    expect(state.paper).toBeNull();
  });

  it("不认识的 sort / view 回落默认值", () => {
    const state = parseLibraryUrl(new URLSearchParams("sort=random&view=table"));
    expect(state.sort).toBe("updated");
    expect(state.view).toBe("list");
  });
});

describe("toLibraryParams", () => {
  it("默认值不写进 URL", () => {
    expect(toLibraryParams(DEFAULT_LIBRARY_STATE).toString()).toBe("");
  });

  it("只写非默认值；空白检索词不写", () => {
    const params = toLibraryParams({ ...DEFAULT_LIBRARY_STATE, sort: "questions", q: "   " });
    expect(params.toString()).toBe("sort=questions");
  });

  it("往返不变", () => {
    const states: LibraryState[] = [
      { folder: "root", q: "", sort: "updated", view: "list", paper: null },
      { folder: "f-1", q: "期中 复习", sort: "name", view: "grid", paper: "p-2" },
      { folder: "all", q: "数学", sort: "questions", view: "list", paper: "p-3" },
    ];
    for (const state of states) {
      expect(parseLibraryUrl(toLibraryParams(state))).toEqual(state);
    }
  });
});
