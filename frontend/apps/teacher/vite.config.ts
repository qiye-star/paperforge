/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// vitest@2.1.9 自己的 dependencies 写死 vite ^5.0.0，与本仓库的 vite ^6.0.1 是两份不同的模块
// 实例；`vitest/config` 给 `vite` 的 `UserConfig` 做的 `test?:` 声明合并因此打不到这里实际用的
// vite@6 类型上，直接在 defineConfig({ …, test: {…} }) 字面量里加 `test` 会被当成多余属性拒绝。
// 先赋给一个不带显式类型标注的变量再传进 defineConfig()：赋值时的类型是从字面量推断出来的
// （带 `test`），传参时不再是「新鲜」对象字面量，TS 不对它做多余属性检查，只做结构兼容检查。
const config = {
  plugins: [react()],
  // 教师端是默认 SPA，挂在域名根上（docs/rebuild/03 的 Nginx 路由表）。
  // 显式写出来是为了让「另外两个 app 为什么要设 base」在三份配置里对称可读；
  // 改成别的值会让 /auth/callback 这类 OIDC 回跳路径失效。
  base: "/",
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8000", changeOrigin: true },
    },
  },
  preview: { port: 5173, strictPort: true },
  build: { outDir: "dist", sourcemap: true },
  // workspace 软链包永远当源码处理，不要被预打包
  optimizeDeps: {
    exclude: ["@jianti/ui", "@jianti/api-client", "@jianti/domain"],
  },
  // @jianti/ui 被排除在预打包之外（上面那条），它自己 import 的 react/react-router
  // 如果不強制去重，会在浏览器里变成第二份独立的 ESM 模块实例——react-dom 的 hooks
  // dispatcher 挂在第一份实例上，第二份永远是 null，表现为 "Invalid hook call"
  // （docs/rebuild/09 落地 AppShell 等真实 hook 时才会踩到，之前 ui 只有占位常量，
  // 从来没触发过这个坑）。
  resolve: {
    dedupe: ["react", "react-dom", "react-router"],
  },
  test: {
    // 44 个 DOM 测试文件各自用 `// @vitest-environment happy-dom` 声明环境，这里只加 motion 的开关。
    setupFiles: ["./src/test-setup.ts"],
  },
};

export default defineConfig(config);
