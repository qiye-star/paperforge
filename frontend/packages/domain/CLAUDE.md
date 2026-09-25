# @jianti/domain

前端共享的**纯逻辑**：零 IO、零 React、零框架依赖。

> **当前状态：docs/rebuild/09 第六节已执行。** 下表五个文件均已逐字/近似逐字移植。
> `question-types.ts` 的 `QuestionType` 联合类型是手写的（不能反向 import
> `@jianti/api-client` 的生成类型），取值需要跟后端契约手动保持同步。

## 从旧代码直接搬运

| 旧文件 | 内容 | 改动 |
|---|---|---|
| `lib/education-taxonomy.ts` | 学段/学科/地区/教材版本、`stageFromGrade` | 原样 |
| `lib/question-labels.ts` | 题型到中文标签的映射 | 落地为 `question-types.ts`，`QuestionType` 手写取值需与生成类型保持一致 |
| `lib/ordered-selection.ts` | `moveOrderedItem` | 原样 |
| `lib/paper-draft.ts` | `resolveInitialPaperQuestions`（去重保序） | 原样 |
| `lib/upload-concurrency.ts` | `createDynamicConcurrencyController` | 只要浏览器那部分 |

## 放什么 / 不放什么

| 放 | 不放 |
|---|---|
| 纯函数、常量表、枚举 | React 组件或 Hook（属于 `@jianti/ui`） |
| 与后端无关的计算逻辑 | 任何 `fetch`（属于 `@jianti/api-client`） |
| 前后端都需要、且必须一致的规则 | 从 OpenAPI 生成的类型（属于 `@jianti/api-client`） |

## 一致性提醒

`education-taxonomy` 这类数据**前后端各持一份**。以后端 OpenAPI 为准，写一个测试比对两边是否一致，避免悄悄分叉。

## 依赖

允许：无（这是最底层）
禁止：`react`、`@jianti/ui`、`@jianti/api-client`、任何 `apps/*`
