import { JIANTI_API_CLIENT_PACKAGE_READY } from "@jianti/api-client";
import { JIANTI_DOMAIN_PACKAGE_READY } from "@jianti/domain";
import { JIANTI_UI_PACKAGE_READY } from "@jianti/ui";
import "@jianti/ui/styles/globals.css";

// 骨架阶段：只验证三个共享包能被正确解析（Vite / tsc / ESLint boundaries）。
export function App() {
  const ready = JIANTI_UI_PACKAGE_READY && JIANTI_API_CLIENT_PACKAGE_READY && JIANTI_DOMAIN_PACKAGE_READY;
  return (
    <div className="page-shell">
      <h1>拣题 · 管理后台</h1>
      <p className="muted">骨架阶段（docs/rebuild/02）。共享包接线状态：{ready ? "OK" : "异常"}</p>
    </div>
  );
}
