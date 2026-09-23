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
});
