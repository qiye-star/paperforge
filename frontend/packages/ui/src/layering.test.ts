// 层级回归：弹出层（Select 列表、外观菜单，portal 到 body）必须压在对话框、侧拉面板、提示条之上——
// 否则对话框里的下拉列表会被对话框自己挡住（13 阶段「新建班级」的年级下拉就是这样坏的）。
// happy-dom 不算层叠上下文，这里直接读样式源码里的 z-index 数字比较（vitest 的 cwd 是本包根目录；
// happy-dom 环境下 import.meta.url 不是 file:// 地址，不能拿来拼路径）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function zIndexOf(file: string, selector: string): number {
  const css = readFileSync(resolve(process.cwd(), "src/styles/components", file), "utf8");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{[^}]*?z-index:\\s*(\\d+)`).exec(css);
  if (!match) throw new Error(`${selector} 在 ${file} 里没有 z-index`);
  return Number(match[1]);
}

describe("弹出层层级", () => {
  const pop = zIndexOf("base.css", ".ui-pop");

  it("高于对话框层", () => {
    expect(pop).toBeGreaterThan(zIndexOf("dialog.css", ".ui-layer"));
  });

  it("高于提示条", () => {
    expect(pop).toBeGreaterThan(zIndexOf("toast.css", ".ui-toasts"));
  });

  it("高于侧拉面板的默认层级（Sheet 的 zIndex 默认 48）", () => {
    expect(pop).toBeGreaterThan(48);
  });
});
