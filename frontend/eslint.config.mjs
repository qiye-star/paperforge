// frontend/eslint.config.mjs
// 必须从 frontend/ 运行：`pnpm lint`（= eslint .）。
// boundaries 的 pattern 是相对 root-path 匹配的；在某个 app 子目录里跑 eslint
// 会让 "apps/*" 一个都匹配不上，所有 import 变成 unknown（见 docs/rebuild/02 修正记录）。
import js from "@eslint/js";
import boundaries from "eslint-plugin-boundaries";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "**/*.tsbuildinfo",
      "packages/api-client/src/generated/**",
      // run.mjs 自己起浏览器时的独立 profile（里面是 Edge 自带扩展的 JS）与默认输出目录，都不是仓库代码
      "tools/ui-audit/.profile/**",
      "tools/ui-audit/out/**",
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },

  {
    files: ["apps/*/src/**/*.{ts,tsx}", "packages/ui/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks, "react-refresh": reactRefresh },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
    },
  },

  {
    // 09c §8.4（决策 51）：不用原生下拉与原生弹窗。
    files: ["apps/*/src/**/*.{ts,tsx}", "packages/ui/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}", "packages/ui/src/test-utils/**"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "confirm", message: "用 @jianti/ui 的 useConfirm()" },
        { name: "prompt", message: "用 @jianti/ui 的 usePrompt()" },
        { name: "alert", message: "结果反馈用 useToast()，错误写在出错的位置" },
      ],
      "no-restricted-properties": [
        "error",
        { object: "window", property: "confirm", message: "用 @jianti/ui 的 useConfirm()" },
        { object: "window", property: "prompt", message: "用 @jianti/ui 的 usePrompt()" },
        { object: "window", property: "alert", message: "结果反馈用 useToast()" },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "JSXOpeningElement[name.name='select']", message: "用 @jianti/ui 的 Select" },
        { selector: "JSXMemberExpression[object.name='motion']", message: "LazyMotion strict：用 m.*，不用 motion.*" },
      ],
    },
  },

  {
    files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
    plugins: { boundaries },
    settings: {
      "boundaries/root-path": import.meta.dirname,
      "boundaries/include": ["apps/**/*", "packages/**/*"],
      "boundaries/elements": [
        { type: "app", mode: "folder", pattern: "apps/*", capture: ["appName"] },
        { type: "ui", mode: "folder", pattern: "packages/ui" },
        { type: "api-client", mode: "folder", pattern: "packages/api-client" },
        { type: "domain", mode: "folder", pattern: "packages/domain" },
      ],
      // 没有这段，"@jianti/ui" 解析不到本地文件 → boundaries 把它当外部包，
      // element-types 规则整个静默放行，不会报错也不会拦截。
      "import/resolver": {
        typescript: {
          alwaysTryTypes: true,
          project: ["tsconfig.base.json", "apps/*/tsconfig.json", "packages/*/tsconfig.json"],
        },
      },
    },
    rules: {
      // 新包忘了在 boundaries/elements 里登记 → 立刻报错，而不是悄悄豁免
      "boundaries/no-unknown": "error",
      "boundaries/no-unknown-files": "off",

      "boundaries/element-types": [
        "error",
        {
          default: "disallow",
          message: "${file.type} 不允许依赖 ${dependency.type}",
          rules: [
            // apps/* → ui / api-client / domain。app 之间互不可见（同一 element 内部除外）。
            { from: ["app"], allow: ["ui", "api-client", "domain"] },
            { from: ["ui"], allow: ["domain"] },
            { from: ["api-client"], allow: ["domain"] },
            { from: ["domain"], allow: [] },
          ],
        },
      ],

      // domain 是纯逻辑，连 React 都不许碰
      "boundaries/external": [
        "error",
        {
          default: "allow",
          rules: [
            {
              from: ["domain"],
              disallow: ["react", "react-dom", "react-router", "@tanstack/*"],
              message: "@jianti/domain 是纯逻辑包，不得依赖 ${dependency.source}",
            },
          ],
        },
      ],
    },
  },

  {
    // "**/*.mjs" 而不是 "*.mjs"：Task 7 的一次性黄金数据脚本
    // `packages/domain/src/paper/__golden__/make-paper-preset-golden.mjs` 在子目录里，
    // 不带 `**/` 的旧 pattern 只匹配仓库根。
    files: ["**/vite.config.ts", "**/*.mjs", "*.config.{js,mjs,ts}", "tools/**/*.mjs"],
    languageOptions: { globals: { ...globals.node } },
  },
);
