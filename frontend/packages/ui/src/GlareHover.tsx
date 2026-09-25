import type { CSSProperties, ReactNode } from "react";

/**
 * 鼠标悬浮触发一次对角扫光，参考 React Bits 的 Glare Hover 手写实现（零依赖）。
 * 纯 CSS `:hover` 触发（见 globals.css 的 `.glare-hover`/`.glare-hover::before`），
 * 这个组件本身只是包一层容器，不需要任何 JS 逻辑或状态。
 *
 * 只用在首页 hero 横幅这一处（`docs/rebuild` 之外的这轮改版计划里定的"只留一处"），
 * 不要撒到普通按钮上。
 */
export interface GlareHoverProps {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}

export function GlareHover({ children, className, style }: GlareHoverProps) {
  return (
    <div className={`glare-hover${className ? ` ${className}` : ""}`} style={style}>
      {children}
    </div>
  );
}
