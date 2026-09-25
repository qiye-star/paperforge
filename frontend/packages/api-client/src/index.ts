/**
 * @jianti/api-client — 后端契约的唯一入口：生成的类型 + 带鉴权的 fetch 封装 + 登录壳。
 *
 * generated/  openapi-typescript 生成，不手改（docs/rebuild/06 第三节，已落地）
 * http.ts     baseURL、token、错误、重试（docs/rebuild/09 第三节，已落地）
 * errors.ts   ApiError：业务代码只认 error.code，禁止匹配 detail 文案（docs/rebuild/09，已落地）
 * auth/       PKCE、登录跳转、回调、session、路由守卫、回跳校验（docs/rebuild/05，已落地）
 * queries/    query-key 工厂、账号菜单数据接线、SSE+轮询降级基础设施（docs/rebuild/09 第四、五节，
 *             已落地；具体资源的 useQuery/useMutation 留给 10~12 阶段按需添加）
 */

export const JIANTI_API_CLIENT_PACKAGE_READY = true;

export * from "./auth";
export * from "./errors";
export * from "./http";
export * from "./queries";

// `export type ... from` 在 `verbatimModuleSyntax` 下编译时整段擦除，Vite 运行时不会去
// 解析 `.d.ts`——这几行的唯一作用是让 `tsconfig.base.json` 的 `skipLibCheck: true` 挡不住
// `make contract` 第三步的 `tsc --noEmit`：没有任何文件 import `generated/schema.d.ts` 时，
// tsc 根本不检查它，第三步就是摆设。先跑一次 `make contract` 生成 `generated/schema.d.ts`
// 之后再加这几行，否则 tsc 会报"找不到模块"。
//
// `export type { X } from "mod"` 是纯粹的重导出，不会在本文件作用域内绑定 X——下面
// `QuestionPage` 要用 `components` 构造类型，需要单独 `import type` 一份。
import type { components } from "./generated/schema";

export type { components, operations, paths } from "./generated/schema";
export type QuestionPage = components["schemas"]["Page_QuestionOut_"];
