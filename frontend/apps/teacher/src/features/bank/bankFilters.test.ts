import { describe, expect, it } from "vitest";

import {
  BANK_PAGE_SIZE,
  UNFILED,
  UNSET,
  bankEmptyReason,
  parseBankUrl,
  patchBankUrl,
  toBankFilters,
  toSearchParams,
  type BankUrlState,
} from "./bankFilters";

function params(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

describe("parseBankUrl", () => {
  it("空参数给出默认值：q 空串、page 1、view list，其余字段不出现", () => {
    expect(parseBankUrl(params(""))).toEqual({ q: "", page: 1, view: "list" });
  });

  it("合法字段原样透传", () => {
    expect(
      parseBankUrl(params("q=三角函数&type=single&tag=期中&documentId=doc-1&folderId=folder-1")),
    ).toEqual({
      q: "三角函数",
      type: "single",
      tag: "期中",
      documentId: "doc-1",
      folderId: "folder-1",
      page: 1,
      view: "list",
    });
  });

  it("未知 type 丢弃", () => {
    expect(parseBankUrl(params("type=essay")).type).toBeUndefined();
  });

  it("未知 answerStatus 丢弃，合法值原样透传", () => {
    expect(parseBankUrl(params("answerStatus=whatever")).answerStatus).toBeUndefined();
    expect(parseBankUrl(params("answerStatus=missing")).answerStatus).toBe("missing");
    expect(parseBankUrl(params("answerStatus=present")).answerStatus).toBe("present");
  });

  it("未知 view 丢弃、落回默认 list，合法的 tiles 透传", () => {
    expect(parseBankUrl(params("view=grid")).view).toBe("list");
    expect(parseBankUrl(params("view=tiles")).view).toBe("tiles");
  });

  it.each([
    ["", 1],
    ["0", 1],
    ["-3", 1],
    ["abc", 1],
    ["2.5", 1],
    ["3", 3],
    ["10", 10],
  ])("page=%s → %i", (raw, expected) => {
    expect(parseBankUrl(params(`page=${raw}`)).page).toBe(expected);
  });

  it("grade/region/textbook 三选一解析成 smart，value 可以是 UNSET 哨兵", () => {
    expect(parseBankUrl(params("grade=高一")).smart).toEqual({ dimension: "grade", value: "高一" });
    expect(parseBankUrl(params("region=华东")).smart).toEqual({ dimension: "region", value: "华东" });
    expect(parseBankUrl(params("textbook=人教版")).smart).toEqual({ dimension: "textbook", value: "人教版" });
    expect(parseBankUrl(params(`grade=${UNSET}`)).smart).toEqual({ dimension: "grade", value: UNSET });
  });

  it("同时出现多个 smart 维度参数时取第一个出现的", () => {
    expect(parseBankUrl(params("region=华东&grade=高一")).smart).toEqual({
      dimension: "region",
      value: "华东",
    });
    expect(parseBankUrl(params("grade=高一&textbook=人教版")).smart).toEqual({
      dimension: "grade",
      value: "高一",
    });
  });

  it("folderId 与 smart 同时出现时二者互斥：保留 folderId，丢掉 smart（规格 §1.3 的 URL 形状示例）", () => {
    const state = parseBankUrl(params("q=三角函数&type=single&folderId=xxx&grade=高一&page=2"));
    expect(state).toEqual({
      q: "三角函数",
      type: "single",
      folderId: "xxx",
      page: 2,
      view: "list",
    });
    expect(state.smart).toBeUndefined();
  });

  it("folderId 可以是 UNFILED（未分类文件夹）", () => {
    expect(parseBankUrl(params(`folderId=${UNFILED}`)).folderId).toBe(UNFILED);
  });
});

describe("toSearchParams", () => {
  it("全默认值时不写任何参数", () => {
    const state: BankUrlState = { q: "", page: 1, view: "list" };
    expect(toSearchParams(state).toString()).toBe("");
  });

  it("非默认字段都写出来，smart 按维度写成对应的参数名", () => {
    const state: BankUrlState = {
      q: "三角函数",
      type: "single",
      tag: "期中",
      documentId: "doc-1",
      smart: { dimension: "region", value: "华东" },
      answerStatus: "missing",
      page: 2,
      view: "tiles",
    };
    const out = toSearchParams(state);
    expect(out.get("q")).toBe("三角函数");
    expect(out.get("type")).toBe("single");
    expect(out.get("tag")).toBe("期中");
    expect(out.get("documentId")).toBe("doc-1");
    expect(out.get("region")).toBe("华东");
    expect(out.get("grade")).toBeNull();
    expect(out.get("textbook")).toBeNull();
    expect(out.get("answerStatus")).toBe("missing");
    expect(out.get("page")).toBe("2");
    expect(out.get("view")).toBe("tiles");
    expect(out.get("folderId")).toBeNull();
  });

  it("folderId 非默认时写出（含 UNFILED）", () => {
    expect(toSearchParams({ q: "", folderId: UNFILED, page: 1, view: "list" }).get("folderId")).toBe(
      UNFILED,
    );
  });

  it("往返：parseBankUrl(toSearchParams(state)) 还原出同一个 state", () => {
    const states: BankUrlState[] = [
      { q: "", page: 1, view: "list" },
      { q: "三角函数", type: "multiple", page: 3, view: "tiles" },
      { q: "", folderId: "folder-1", page: 1, view: "list" },
      { q: "", smart: { dimension: "grade", value: UNSET }, page: 1, view: "list" },
      { q: "", answerStatus: "present", tag: "标签", documentId: "doc-9", page: 5, view: "list" },
    ];
    for (const state of states) {
      expect(parseBankUrl(toSearchParams(state))).toEqual(state);
    }
  });
});

describe("patchBankUrl", () => {
  const base: BankUrlState = { q: "三角函数", type: "single", page: 3, view: "tiles" };

  it("改 page：只改 page 时不重置", () => {
    expect(patchBankUrl(base, { page: 5 })).toEqual({ ...base, page: 5 });
  });

  it("改 view：只改 view 时不重置 page", () => {
    expect(patchBankUrl(base, { view: "list" })).toEqual({ ...base, view: "list" });
  });

  it("同时改 page 与 view：仍不重置（两者都在豁免范围内）", () => {
    expect(patchBankUrl(base, { page: 7, view: "list" })).toEqual({ ...base, page: 7, view: "list" });
  });

  it("改 q（page/view 以外的字段）：page 重置为 1", () => {
    expect(patchBankUrl(base, { q: "新关键词" })).toEqual({ ...base, q: "新关键词", page: 1 });
  });

  it("改 type：page 重置为 1", () => {
    expect(patchBankUrl(base, { type: "fill" })).toEqual({ ...base, type: "fill", page: 1 });
  });

  it("设置 folderId 时清掉 smart", () => {
    const withSmart: BankUrlState = { q: "", smart: { dimension: "grade", value: "高一" }, page: 1, view: "list" };
    const next = patchBankUrl(withSmart, { folderId: "folder-1" });
    expect(next.folderId).toBe("folder-1");
    expect(next.smart).toBeUndefined();
    expect(next.page).toBe(1);
  });

  it("设置 smart 时清掉 folderId", () => {
    const withFolder: BankUrlState = { q: "", folderId: "folder-1", page: 1, view: "list" };
    const next = patchBankUrl(withFolder, { smart: { dimension: "region", value: "华东" } });
    expect(next.smart).toEqual({ dimension: "region", value: "华东" });
    expect(next.folderId).toBeUndefined();
  });
});

describe("toBankFilters", () => {
  const scope = { subject: "数学", stage: "high" } as const;

  it("默认状态：只带教学范围、page 与默认 pageSize（30），其余筛选一律不出现", () => {
    expect(BANK_PAGE_SIZE).toBe(30);
    expect(toBankFilters({ q: "", page: 1, view: "list" }, scope)).toEqual({
      subject: "数学",
      stage: "high",
      page: 1,
      pageSize: 30,
    });
  });

  it("q 去掉首尾空白后才进请求；纯空白等于没填", () => {
    expect(toBankFilters({ q: "  三角函数 ", page: 1, view: "list" }, scope).q).toBe("三角函数");
    expect(toBankFilters({ q: "   ", page: 1, view: "list" }, scope)).not.toHaveProperty("q");
  });

  it("type / tag / documentId / answerStatus / page 原样透传；view 不进请求（纯展示）", () => {
    const state: BankUrlState = {
      q: "函数",
      type: "fill",
      tag: "期中",
      documentId: "doc-1",
      answerStatus: "missing",
      page: 4,
      view: "tiles",
    };
    expect(toBankFilters(state, scope)).toEqual({
      q: "函数",
      type: "fill",
      tag: "期中",
      documentId: "doc-1",
      answerStatus: "missing",
      subject: "数学",
      stage: "high",
      page: 4,
      pageSize: 30,
    });
  });

  it("smart 按维度落到 grade / region / textbook 之一，UNSET 哨兵原样透传", () => {
    const base: BankUrlState = { q: "", page: 1, view: "list" };
    expect(toBankFilters({ ...base, smart: { dimension: "grade", value: "高一" } }, scope)).toMatchObject({ grade: "高一" });
    expect(toBankFilters({ ...base, smart: { dimension: "region", value: "浙江" } }, scope)).toMatchObject({ region: "浙江" });
    const unsetTextbook = toBankFilters({ ...base, smart: { dimension: "textbook", value: UNSET } }, scope);
    expect(unsetTextbook).toMatchObject({ textbook: UNSET });
    expect(unsetTextbook).not.toHaveProperty("grade");
    expect(unsetTextbook).not.toHaveProperty("region");
  });

  it("folderId 透传，含未分类哨兵 UNFILED", () => {
    const base: BankUrlState = { q: "", page: 1, view: "list" };
    expect(toBankFilters({ ...base, folderId: "folder-1" }, scope).folderId).toBe("folder-1");
    expect(toBankFilters({ ...base, folderId: UNFILED }, scope).folderId).toBe("unfiled");
  });

  it("parseBankUrl 把空串 tag / documentId / folderId / smart 值当「已设置」——建请求时一律当没设置", () => {
    const state = parseBankUrl(params("tag=&documentId=&folderId="));
    expect(state).toMatchObject({ tag: "", documentId: "", folderId: "" });
    expect(toBankFilters(state, scope)).toEqual({ subject: "数学", stage: "high", page: 1, pageSize: 30 });
    expect(toBankFilters(parseBankUrl(params("grade=")), scope)).not.toHaveProperty("grade");
  });
});

describe("bankEmptyReason", () => {
  const base: BankUrlState = { q: "", page: 1, view: "list" };

  it("自建文件夹、没有检索条件 → folder（「这个文件夹还是空的」）", () => {
    expect(bankEmptyReason({ ...base, folderId: "folder-1" })).toBe("folder");
  });

  it("「未分类」、没有检索条件 → unfiled", () => {
    expect(bankEmptyReason({ ...base, folderId: UNFILED })).toBe("unfiled");
  });

  it("没选文件夹 → filtered（查询仍按教学范围过滤，不说「文件夹」）", () => {
    expect(bankEmptyReason(base)).toBe("filtered");
    expect(bankEmptyReason({ ...base, folderId: "" })).toBe("filtered");
  });

  it("有任一检索条件（关键词 / 题型 / 标签 / 来源 / 答案 / 智能目录）→ filtered，哪怕同时在文件夹里", () => {
    const inFolder: BankUrlState = { ...base, folderId: "folder-1" };
    expect(bankEmptyReason({ ...inFolder, q: "函数" })).toBe("filtered");
    expect(bankEmptyReason({ ...inFolder, type: "single" })).toBe("filtered");
    expect(bankEmptyReason({ ...inFolder, tag: "期中" })).toBe("filtered");
    expect(bankEmptyReason({ ...inFolder, documentId: "doc-1" })).toBe("filtered");
    expect(bankEmptyReason({ ...inFolder, answerStatus: "missing" })).toBe("filtered");
    expect(bankEmptyReason({ ...base, smart: { dimension: "grade", value: "高一" } })).toBe("filtered");
  });

  it("只有空白 / 空串的条件不算检索条件", () => {
    expect(bankEmptyReason({ ...base, folderId: "folder-1", q: "  ", tag: "", documentId: "" })).toBe("folder");
  });
});
