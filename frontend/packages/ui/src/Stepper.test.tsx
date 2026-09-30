// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { Stepper, type StepperStep } from "./Stepper";
import { renderWithUi } from "./test-utils";

const steps: StepperStep[] = [
  { key: "a", title: "上传", meta: "王老师", time: "09-01 10:00", status: "done" },
  { key: "b", title: "识题", status: "current", content: <span id="extra">附加</span> },
  { key: "c", title: "入库", status: "todo" },
];

describe("Stepper", () => {
  it("有序列表；仅当前步 aria-current=step；状态类正确", async () => {
    const view = await renderWithUi(<Stepper steps={steps} aria-label="来源" />);
    const list = view.container.querySelector("ol.ui-stepper")!;
    expect(list.getAttribute("aria-label")).toBe("来源");
    const items = [...list.querySelectorAll("li")];
    expect(items.map((li) => li.className)).toEqual(["ui-step is-done", "ui-step is-current", "ui-step is-todo"]);
    expect(items.map((li) => li.getAttribute("aria-current"))).toEqual([null, "step", null]);
    expect(view.container.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    await view.unmount();
  });

  it("渲染 meta / time / content；状态文字给读屏；连接线只有 n-1 条", async () => {
    const view = await renderWithUi(<Stepper steps={steps} />);
    expect(view.container.textContent).toContain("王老师");
    expect(view.container.querySelector("time")!.textContent).toBe("09-01 10:00");
    expect(view.container.querySelector("#extra")).not.toBeNull();
    expect(view.container.textContent).toContain("（进行中）");
    expect(view.container.querySelectorAll(".ui-step-line")).toHaveLength(2);
    await view.unmount();
  });
});
