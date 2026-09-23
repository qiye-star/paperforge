import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".vinext/**",
    ".wrangler/**",
    "dist/**",
    "data/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // 新系统骨架（docs/rebuild/02）：各自有独立的 eslint 配置，
    // 不应被这份 Next.js 规则集扫描。
    "backend/**",
    "frontend/**",
  ]),
]);

export default eslintConfig;
