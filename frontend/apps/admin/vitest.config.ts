import { defineConfig, mergeConfig } from "vitest/config";

import viteConfig from "./vite.config";

// vitest 一旦发现同目录下的 vitest.config.ts 就不会再读 vite.config.ts，需要显式 merge 进来
// 才能保留 dev/build 那份的插件与 resolve.dedupe（同 apps/student）。
// 默认环境是 vitest 的 node，需要
// DOM 的测试用 `// @vitest-environment happy-dom` 逐文件声明，照 apps/teacher 现有测试的写法。
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      restoreMocks: true,
      // guards.test 会一次性动态 import 全部页面（含 recharts / katex），冷启动并行时可能超过默认 5s（FB3、FC3 均遇到）。
      testTimeout: 20000,
      // 13 Phase B：DOM 测试挂真 @jianti/ui 组件（motion），照教师端关掉动画。
      setupFiles: ["./src/test-setup.ts"],
    },
  }),
);
