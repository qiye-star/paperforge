import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 端口约定见 docs/rebuild/02：teacher 5173 / student 5174 / admin 5175（避开旧 Next 的 3050）
export default defineConfig({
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
});
