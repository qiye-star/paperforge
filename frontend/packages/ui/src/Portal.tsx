// Portal.tsx —— 下拉列表、对话框、侧拉面板、提示都挂到 body，避免被 overflow:hidden 截掉。
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export function Portal({ children }: { children: ReactNode }) {
  if (typeof document === "undefined") return null;
  return createPortal(children, document.body);
}
