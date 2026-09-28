// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { PageHeader } from "./PageHeader";
import { renderWithUi } from "./test-utils";

describe("PageHeader", () => {
  it("图标块 + h1 + 摘要 + 右侧操作", async () => {
    const view = await renderWithUi(<PageHeader title="工作台" icon={<svg data-icon />} summary={<span className="pip attention">7 份待审核</span>} actions={<button>导入试卷</button>} />);
    const header = view.container.querySelector("header.ui-page-header")!;
    expect(header.querySelector(".ui-page-tile [data-icon]")).not.toBeNull();
    expect(header.querySelector("h1")?.textContent).toBe("工作台");
    expect(header.querySelector(".ui-page-summary")?.textContent).toBe("7 份待审核");
    expect(header.querySelector(".ui-page-actions button")?.textContent).toBe("导入试卷");
    await view.unmount();
  });
});
