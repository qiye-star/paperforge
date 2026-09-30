/**
 * 名册导入用到的两个 CSV 的生成（纯函数，零 IO；下载动作单独放 `downloadCsv`）：
 *   - 名册模板：学号,姓名,座号 + 两行示例（静态内容，无需转义防护）
 *   - 初始密码清单：学号,姓名,用户名,初始密码（来自服务端一次性响应）
 *
 * 约定：UTF-8 带 BOM（Excel 直接打开不乱码）、CRLF 行尾；含逗号 / 双引号 / 换行的单元格加引号并把 `"` 写成 `""`。
 * 公式注入防护：用户提供的文本列（学号 / 姓名 / 用户名）若以 `= + - @`（或制表符 / 回车）开头，前面补一个单引号，
 * Excel 就不会把它当公式执行。**初始密码列不做这个处理**——那是要原样交给学生的凭据，改了就登不上。
 */
import type { RosterAccount } from "@jianti/api-client";

export const CSV_BOM = "﻿";

const FORMULA_LEAD = /^[=+\-@\t\r]/;

/** 以公式触发字符开头就补一个前置单引号。 */
export function guardFormula(value: string): string {
  return FORMULA_LEAD.test(value) ? `'${value}` : value;
}

/** 单个单元格：可选公式防护，再按 RFC 4180 转义。 */
export function csvCell(value: string, options: { guard?: boolean } = {}): string {
  const text = options.guard ? guardFormula(value) : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 拼一份 CSV 文本（BOM + CRLF，末尾带换行）。`guardColumns` 是要做公式防护的列下标。 */
export function buildCsv(rows: readonly (readonly string[])[], guardColumns: readonly number[] = []): string {
  const guarded = new Set(guardColumns);
  const lines = rows.map((row) => row.map((cell, index) => csvCell(cell, { guard: guarded.has(index) })).join(","));
  return `${CSV_BOM}${lines.join("\r\n")}\r\n`;
}

export const ROSTER_TEMPLATE_HEADER = ["学号", "姓名", "座号"] as const;

/** 模板：表头 + 两行示例（学号 / 姓名 / 座号）。 */
export function rosterTemplateCsv(): string {
  return buildCsv([
    ROSTER_TEMPLATE_HEADER,
    ["2026001", "张三", "1"],
    ["2026002", "李四", "2"],
  ]);
}

export const PASSWORD_CSV_HEADER = ["学号", "姓名", "用户名", "初始密码"] as const;

/** 初始密码清单：学号 / 姓名 / 用户名做公式防护，初始密码（第 4 列）原样。 */
export function initialPasswordsCsv(accounts: readonly RosterAccount[]): string {
  return buildCsv(
    [PASSWORD_CSV_HEADER, ...accounts.map((a) => [a.studentNo, a.name, a.username, a.initialPassword])],
    [0, 1, 2],
  );
}

/** 文件名里不能出现的字符换成下划线。 */
export function safeFileName(name: string): string {
  const forbidden = '\\/:*?"<>|';
  const cleaned = [...name].map((ch) => (ch.charCodeAt(0) < 32 || forbidden.includes(ch) ? "_" : ch)).join("");
  return cleaned.trim() || "班级";
}

/**
 * 点击之后多久释放 Blob URL。`setTimeout(0)` 在部分浏览器（Firefox）里会赶在下载真正读取 Blob 之前撤销，
 * 下载落空；等一会儿再释放，Blob 只多在内存里留几秒。
 */
export const CSV_URL_REVOKE_DELAY_MS = 10_000;

/** 触发浏览器下载（Blob URL，下载开始后延时释放）。 */
export function downloadCsv(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), CSV_URL_REVOKE_DELAY_MS);
}

/** 初始密码清单的纯文本形式（制表符分隔，可直接粘进表格；用于一次性密码面板的显示与复制）。 */
export function initialPasswordsText(accounts: readonly RosterAccount[]): string {
  return [PASSWORD_CSV_HEADER, ...accounts.map((a) => [a.studentNo, a.name, a.username, a.initialPassword])]
    .map((row) => row.join("\t"))
    .join("\n");
}
