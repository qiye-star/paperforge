import { defineConfig } from "vitest/config";

// @jianti/ui 的组件测试全部跑在 happy-dom 里；motion 在 setup 里关掉动画（规格 4.0）。
export default defineConfig({
  test: {
    environment: "happy-dom",
    setupFiles: ["./src/test-setup.ts"],
  },
});
