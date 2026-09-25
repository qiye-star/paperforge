# @jianti/domain

前端共享的**纯逻辑**：零 IO、零 React、零框架依赖。

> **当前状态：骨架 + `pdf/`（双路解析路径 A，[`docs/rebuild/08b`](../../../docs/rebuild/08b-双路解析与交叉校验.md)）已落地；
> 同时 [`docs/rebuild/09`](../../../docs/rebuild/09-前端骨架与设计系统.md) 第六节已执行，下表五个文件均已逐字/近似逐字移植。**
> `question-types.ts` 的 `QuestionType` 联合类型是手写的（不能反向 import
> `@jianti/api-client` 的生成类型），取值需要跟后端契约手动保持同步。
> `pdf/` 是本阶段新增的实质内容，见下方专门一节。

## `pdf/`：双路解析路径 A（08b）

浏览器渲染 PDF 页面（`pdfjs-dist`，教师端上传流程，见 `docs/rebuild/10`）时顺手产出的
两类东西——文字层（`getTextContent()`）与内嵌图片（`getOperatorList()` 里的
XObject）——在这里被解析成与后端 `jianti_domains.ingestion.schema.ParseResult`
一致的结构。八个文件按依赖顺序（`coords.ts` 是最底层的坐标换算，被两处文字/坐标路径
共用）：

```
coords.ts          pt/左下 → 0-100%/左上的两个基础换算（唯一转换点，见下）
questionAnchors.ts 题号锚点正则（`scanQuestionAnchors`，供 parseSections/parseQuestions 共用）
readingOrder.ts    text items → 阅读顺序纯文本（分栏检测、页眉页脚剔除）
parseSections.ts   阅读顺序文本 → 节列表（【英语部分】等锚点，无锚点时退化成单节）
parseQuestions.ts  阅读顺序文本 + 节列表 → 题目（题号/选项/分值/答案/解析切分，
                   含"故此题选A"这类答案回抽正则，见 08b 文档 §3.4）
extractImages.ts   getOperatorList() → 图片精确坐标（CTM 栈，pt/左下 → 转换成
                   0-100%/左上，与后端 ParsedImage 坐标系对齐）
groupOptions.ts    图片候选 → 图片选项几何分组假设（x 对齐/y 等距/尺寸相近，
                   交给视觉路径确认，不是最终结论）
associateImages.ts 提取出的图片按坐标归属到题目（跨页题目的图片关联）
```

八个模块都从 `src/index.ts` re-export，app 直接 `import { ... } from "@jianti/domain"` 即可。
`pdf/parseQuestions.ts` 自带的 `QuestionType` 与 `question-types.ts` 的同名类型取值相同，
`index.ts` 把它别名成 `ParsedQuestionType` 以免 `export *` 重名冲突。

**坐标系约定必须与后端一致**：`extractImages.ts`/`groupOptions.ts` 一律用 0-100
百分比、原点左上（`extractImages.ts::toPercentBox` 是唯一的转换点）——PDF 原生的
pt/左下坐标绝不能泄漏到这一层以外，否则后端 `ParsedImage` 的硬约束（只接受一种坐标系）
会在题图裁剪时静默错位。

**测试如何在没有真实浏览器的情况下验证 CTM/图片提取逻辑**：`extractImages.test.ts`/
`groupOptions.test.ts` 用 `pdfjs-dist/legacy/build/pdf.mjs`（Node 端构建）在纯 Node
环境里读取 `docs/pdf_test/2020答案.pdf` 的真实字节，对照文档记录的黄金坐标——
`page.getOperatorList()` 给出的图片坐标不需要任何 canvas/渲染依赖就是精确的；
`page.objs.get()` 的位图解析则只有在这一页真的 `render()` 过之后才可用（这是 pdf.js
本身的行为，不是 Node 环境限制），生产环境里这一步免费——教师端本来就先渲染页面
JPEG，`extractImages()` 在那之后调用，`page.objs` 早已经填充好。真的需要在测试里解码
出位图（目前的测试不需要）时，参照 `pdfjs-dist` 自己的 `optionalDependencies`：
`@napi-rs/canvas`（预编译二进制，Windows 友好，不要用老的 `canvas` 包）。

`pdf/` 只产出结构化数据，不碰上传——把结果发去后端（`POST /documents/{id}/pages` 的
`textLayer`/`imageHypotheses`，`POST /documents/{id}/queue` 的 `textParseResult`）
是教师端上传流程的职责，留给 `docs/rebuild/10`。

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

允许：`pdfjs-dist`（08b 新增，`pdf/` 子树专用——仍是这条依赖图的最底层，`pdfjs-dist`
本身不依赖 React/框架）；其余五个模块零依赖
禁止：`react`、`@jianti/ui`、`@jianti/api-client`、任何 `apps/*`
