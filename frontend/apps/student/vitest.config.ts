import { defineConfig, mergeConfig } from "vitest/config";

import viteConfig from "./vite.config";

// vitest 一旦发现同目录下的 vitest.config.ts 就不会再读 vite.config.ts，需要显式 merge 进来
// 才能保留 dev/build 那份的插件与 resolve.dedupe（同 apps/teacher 的隐式行为——teacher 没有
// 单独的 vitest 配置，vitest 直接用它的 vite.config.ts）。默认环境是 vitest 的 node，需要
// DOM 的测试用 `// @vitest-environment happy-dom` 逐文件声明，照 apps/teacher 现有测试的写法。
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      restoreMocks: true,
      // 09c §4.0：测试不等动画（MotionGlobalConfig.skipAnimations = true）。直接复用 @jianti/ui 的 setup 文件——
      // 学生端没有直接依赖 motion，不必为一行开关单独加依赖。
      setupFiles: ["../../packages/ui/src/test-setup.ts"],
    },
  }),
);
