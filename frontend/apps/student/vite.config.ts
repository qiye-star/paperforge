import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // 学生端挂在 /student/ 前缀下（docs/rebuild/03 的 Nginx 路由表）。
  // 必须是绝对路径且带尾斜杠：产物里的资源 URL 会写成 /student/assets/xxx.js，
  // 与 nginx 的 `try_files $uri $uri/ /student/index.html;` 天然对齐。
  // 绝不能写 "./"：深层路径 /student/homework/123 刷新时 nginx 回退到
  // /student/index.html，相对路径会被浏览器按当前 URL 解析成
  // /student/homework/assets/xxx.js，直接 404。
  // 副作用：dev server 入口变成 http://localhost:5174/student/，裸 / 返回 404。
  base: "/student/",
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8000", changeOrigin: true },
    },
  },
  preview: { port: 5174, strictPort: true },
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
