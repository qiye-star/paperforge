import { useRef, type CSSProperties, type MouseEvent, type ReactNode } from "react";

/**
 * 按钮点击反馈：点击处炸开几道细火花线，参考 React Bits 的 Click Spark 交互手感手写实现
 * （零依赖，不是安装的 npm 包）。`sparkColor` 默认 `currentColor`——不写死颜色，套在任何
 * 按钮上都能自动配对该按钮的文字色。
 *
 * 用 `onClickCapture`（捕获阶段）而不是 `onClick`，这样不会干扰被包裹元素自己的点击处理逻辑
 * （比如它自己的 `onClick` 或 `stopPropagation()`），纯粹附加视觉反馈。
 */
export interface ClickSparkProps {
  children: ReactNode;
  sparkColor?: string;
  sparkCount?: number;
  sparkRadius?: number;
  duration?: number;
  className?: string;
  style?: CSSProperties;
}

export function ClickSpark({
  children,
  sparkColor = "currentColor",
  sparkCount = 7,
  sparkRadius = 26,
  duration = 500,
  className,
  style,
}: ClickSparkProps) {
  const containerRef = useRef<HTMLSpanElement>(null);

  function handleClickCapture(event: MouseEvent<HTMLSpanElement>) {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    for (let i = 0; i < sparkCount; i += 1) {
      const dot = document.createElement("span");
      dot.className = "click-spark-dot";
      const angle = ((Math.PI * 2) / sparkCount) * i + Math.random() * 0.4;
      const dist = sparkRadius + Math.random() * (sparkRadius * 0.5);
      dot.style.left = `${x}px`;
      dot.style.top = `${y}px`;
      dot.style.background = sparkColor;
      dot.style.setProperty("--dx", `${Math.cos(angle) * dist}px`);
      dot.style.setProperty("--dy", `${Math.sin(angle) * dist}px`);
      dot.style.animationDuration = `${duration}ms`;
      container.appendChild(dot);
      setTimeout(() => dot.remove(), duration + 20);
    }
  }

  return (
    <span
      ref={containerRef}
      className={`click-spark${className ? ` ${className}` : ""}`}
      style={style}
      onClickCapture={handleClickCapture}
    >
      {children}
    </span>
  );
}
