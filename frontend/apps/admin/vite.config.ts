import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // 管理后台挂在 /admin/ 前缀下。理由与 apps/student 完全相同，见那里的注释。
  // dev server 入口变成 http://localhost:5175/admin/。
  base: "/admin/",
  server: {
    port: 5175,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8000", changeOrigin: true },
    },
  },
  preview: { port: 5175, strictPort: true },
  build: { outDir: "dist", sourcemap: true },
  optimizeDeps: {
    exclude: ["@jianti/ui", "@jianti/api-client", "@jianti/domain"],
  },
  // 见 apps/teacher/vite.config.ts 同一处注释：@jianti/ui 排除在预打包外，
  // 不强制去重会在浏览器里产生第二份 react 模块实例，hooks dispatcher 读到 null。
  resolve: {
    dedupe: ["react", "react-dom", "react-router"],
  },
});
