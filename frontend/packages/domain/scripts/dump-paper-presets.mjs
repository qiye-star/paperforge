/**
 * 把 `PAPER_PRESETS`（v1 冻结常量）导出到后端的 `preset_v1.json`。
 *
 * 用法（在 frontend/ 下）：`pnpm --filter @jianti/domain dump:paper-presets`
 *
 * 实现上借 vitest 的 TS 转译执行 `src/paper/paper-preset-v1.test.ts` 的写文件分支——
 * 这个包的 TS 源码用无扩展名 import，裸 `node` 跑不了。改了预设常量后必须重跑并提交 JSON。
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const result = spawnSync("pnpm", ["exec", "vitest", "run", "src/paper/paper-preset-v1.test.ts"], {
  cwd,
  stdio: "inherit",
  shell: true,
  env: { ...process.env, UPDATE_PRESET_JSON: "1" },
});
process.exit(result.status ?? 1);
