// @vitest-environment happy-dom
import { useContext } from "react";
import { describe, expect, it } from "vitest";

import { AnimatedItem, AnimatedList, StaggerContext } from "./AnimatedList";
import { flushMotion, renderWithUi } from "./test-utils";

function Probe() {
  const { stagger } = useContext(StaggerContext);
  return <i className="probe">{String(stagger)}</i>;
}

function List({ ids, hasData, staggerKey = "docs" }: { ids: string[]; hasData: boolean; staggerKey?: string }) {
  return (
    <AnimatedList staggerKey={staggerKey} hasData={hasData} as="ul">
      <Probe key="probe" />
      {ids.map((id, index) => (
        <AnimatedItem key={id} as="li" index={index} className="row" data-id={id}>{id}</AnimatedItem>
      ))}
    </AnimatedList>
  );
}

describe("AnimatedList", () => {
  it("只在这一页第一次拿到数据时错峰；之后的刷新不再错峰；换 key 视为新的一页", async () => {
    const view = await renderWithUi(<List ids={[]} hasData={false} />);
    expect(view.container.querySelector(".probe")?.textContent).toBe("false");
    await view.render(<List ids={["a", "b"]} hasData />);
    expect(view.container.querySelector(".probe")?.textContent).toBe("true");
    await view.render(<List ids={["a", "b", "c"]} hasData />);
    expect(view.container.querySelector(".probe")?.textContent).toBe("false");
    await view.render(<List ids={["x"]} hasData staggerKey="other" />);
    expect(view.container.querySelector(".probe")?.textContent).toBe("true");
    await view.unmount();
  });

  it("移除的行退场后卸载；属性与类名透传", async () => {
    const view = await renderWithUi(<List ids={["a", "b"]} hasData />);
    expect(view.container.querySelector('li.row[data-id="a"]')).not.toBeNull();
    await view.render(<List ids={["b"]} hasData />);
    await flushMotion();
    expect(view.container.querySelectorAll("li.row")).toHaveLength(1);
    await view.unmount();
  });

  it("exit 可以覆盖默认的淡出（带位移的退场也在动画结束后卸载）", async () => {
    function Custom({ ids }: { ids: string[] }) {
      return (
        <AnimatedList staggerKey="custom" hasData as="ul">
          {ids.map((id, index) => (
            <AnimatedItem key={id} as="li" index={index} className="row" exit={{ opacity: 0, x: 24 }}>{id}</AnimatedItem>
          ))}
        </AnimatedList>
      );
    }
    const view = await renderWithUi(<Custom ids={["a", "b"]} />);
    await view.render(<Custom ids={["b"]} />);
    await flushMotion();
    expect(view.container.querySelectorAll("li.row")).toHaveLength(1);
    await view.unmount();
  });
});
