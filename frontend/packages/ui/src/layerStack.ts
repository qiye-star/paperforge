// layerStack.ts —— 叠放层（对话框、模态侧拉面板）的先后：只有最上面一层响应 Esc 与 Tab 焦点锁。
import { useCallback, useEffect, useRef } from "react";

const stack: symbol[] = [];

export function useLayer(active: boolean): () => boolean {
  const id = useRef<symbol | null>(null);
  useEffect(() => {
    if (!active) return;
    const layer = Symbol("layer");
    stack.push(layer);
    id.current = layer;
    return () => {
      const index = stack.indexOf(layer);
      if (index >= 0) stack.splice(index, 1);
      id.current = null;
    };
  }, [active]);
  return useCallback(() => id.current !== null && stack[stack.length - 1] === id.current, []);
}
