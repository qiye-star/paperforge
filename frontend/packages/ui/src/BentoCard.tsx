import { useRef, type MouseEvent, type ReactNode } from "react";

/**
 * 数据卡片：鼠标跟随的柔光 + 描边发光，参考 React Bits 的 Magic Bento 手写实现（零依赖，
 * 只要悬浮光斑 + 描边发光两个效果，不要它的 3D 倾斜/粒子/磁吸——那些偏"炫技"，跟"工作区
 * 保持克制"的方向不符，见改版计划）。
 *
 * 纯展示：不取数，数字/文案由调用方传入。
 */
export interface BentoCardProps {
  category: string;
  value: ReactNode;
  unit?: string;
  description: string;
}

export function BentoCard({ category, value, unit, description }: BentoCardProps) {
  const ref = useRef<HTMLDivElement>(null);

  function handleMouseMove(event: MouseEvent<HTMLDivElement>) {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty("--mx", `${((event.clientX - rect.left) / rect.width) * 100}%`);
    el.style.setProperty("--my", `${((event.clientY - rect.top) / rect.height) * 100}%`);
  }

  return (
    <div ref={ref} className="bento-card" onMouseMove={handleMouseMove}>
      <span className="bento-card-cat">{category}</span>
      <div className="bento-card-value">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      <p className="bento-card-desc">{description}</p>
    </div>
  );
}
