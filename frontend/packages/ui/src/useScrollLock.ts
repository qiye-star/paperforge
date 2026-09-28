// useScrollLock.ts —— 对话框 / 模态面板打开时锁住背后的滚动（body 与主区 .app-main），可嵌套。
import { useEffect } from "react";

let locks = 0;

export function useScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    locks += 1;
    document.documentElement.setAttribute("data-scroll-lock", "");
    return () => {
      locks -= 1;
      if (locks === 0) document.documentElement.removeAttribute("data-scroll-lock");
    };
  }, [active]);
}
