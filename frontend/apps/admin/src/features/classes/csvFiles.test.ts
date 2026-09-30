import { describe, expect, it } from "vitest";

import { buildCsv, csvCell, CSV_BOM, guardFormula, initialPasswordsCsv, rosterTemplateCsv, safeFileName } from "./csvFiles";

describe("csvCell", () => {
  it("含逗号 / 引号 / 换行时加引号，引号翻倍", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("第一行\n第二行")).toBe('"第一行\n第二行"');
    expect(csvCell("a\rb")).toBe('"a\rb"');
    expect(csvCell("plain")).toBe("plain");
  });

  it("guard：= + - @ 开头补单引号，其他不动", () => {
    for (const lead of ["=", "+", "-", "@"]) expect(guardFormula(`${lead}1+1`)).toBe(`'${lead}1+1`);
    expect(guardFormula("\t=1")).toBe("'\t=1");
    expect(guardFormula("张三")).toBe("张三");
    expect(csvCell("=HYPERLINK(\"x\")", { guard: true })).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("=1", { guard: false })).toBe("=1");
  });
});

describe("buildCsv", () => {
  it("BOM 开头、CRLF 分行、末尾换行", () => {
    const text = buildCsv([["a", "b"], ["1", "2"]]);
    expect(text.startsWith(CSV_BOM)).toBe(true);
    expect(text).toBe(`${CSV_BOM}a,b\r\n1,2\r\n`);
  });

  it("只对指定列做公式防护", () => {
    expect(buildCsv([["=a", "=b"]], [0])).toBe(`${CSV_BOM}'=a,=b\r\n`);
  });
});

describe("rosterTemplateCsv", () => {
  it("表头 + 两行示例，带 BOM", () => {
    const text = rosterTemplateCsv();
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).split("\r\n")).toEqual(["学号,姓名,座号", "2026001,张三,1", "2026002,李四,2", ""]);
  });
});

describe("initialPasswordsCsv", () => {
  const accounts = [
    { studentNo: "0901", name: "王,小明", username: "ab12cd34-0901", initialPassword: "-Ab3\"x,9" },
    { studentNo: "=1", name: "@张三", username: "u", initialPassword: "+Zz9" },
  ];
  const lines = initialPasswordsCsv(accounts).slice(1).split("\r\n");

  it("表头与转义", () => {
    expect(lines[0]).toBe("学号,姓名,用户名,初始密码");
    expect(lines[1]).toBe('0901,"王,小明",ab12cd34-0901,"-Ab3""x,9"');
  });

  it("用户提供的列防公式注入，初始密码原样（不加单引号）", () => {
    expect(lines[2]).toBe("'=1,'@张三,u,+Zz9");
    expect(lines[1]).toContain('"-Ab3""x,9"');
  });
});

describe("safeFileName", () => {
  it("替换非法字符，空名回退", () => {
    expect(safeFileName(String.raw`七\年/级:1"班`)).toBe("七_年_级_1_班");
    expect(safeFileName("  ")).toBe("班级");
  });
});
