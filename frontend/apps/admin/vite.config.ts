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
});
