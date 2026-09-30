# @jianti/domain

## 职责

前端共享的**纯逻辑**：零 IO、零 React、零框架依赖。

## 目录

```
src/
├─ education-taxonomy.ts · question-types.ts · ordered-selection.ts · paper-draft.ts
│  paper-answer-pairing.ts · answer-number-matching.ts · question-source.ts · upload-concurrency.ts
├─ pdf/      双路解析路径 A（08b/10d/10e），见下
├─ review/   boxMath.ts：审核台框几何
├─ paper/    卷面模型（12）：paper-style / paper-presets / paper-numbering / paper-sheet-model / paper-items（含 __golden__ 黄金测试）
├─ answer/   学生作答辅助（13）：imageResize / autosave / mathSymbols / answerDraft
└─ index.ts  统一导出（`pdf/parseQuestions` 的 `QuestionType` 别名为 `ParsedQuestionType` 以免重名）
scripts/run-path-a.ts   在纯 Node 里跑路径 A，产出后端基准脚本 bench_08b.py 所需 JSON（输出目录由命令行给定；
                        `tmp-bench-out/` 只是约定名，已在本包 .gitignore）
```

## 常用命令

```bash
pnpm --filter @jianti/domain test
cd frontend/packages/domain && npx tsc --noEmit
node --experimental-strip-types scripts/run-path-a.ts <pdf路径> <输出目录>
```

本包没有 `lint` 脚本（lint 只能从 `frontend/` 根跑一次）。

## 当前落地范围

- 通用：学段/学科/地区/教材（`education-taxonomy`）、题型标签（`question-types`，`QuestionType` **手写**，取值需与后端契约手动同步）、
  有序选择、组卷去重保序、答案卷配对与数字匹配、并发控制器。
- `question-source.ts`：`formatQuestionSource(source)` → `{ title, detail }`（「2021答案 · 数学部分 · 第 11 题」/「9月27日 10:49 上传[ · 原卷已移除]」，
  本机时区，无时区后缀按 UTC），另有 `questionSourceDocumentTitle`、`questionSourceLocation`；`origin = "generated"`（变式采用时的合成文档）
  另写「AI 变式 · 由《…》第 N 题生成」，出处取 `generatedFrom`，不写「上传」「原卷已移除」。入参是结构类型 `QuestionSourceFields`
  （本包不能 import 生成类型）；审核台、题库卡片、组卷已选题共用。
- `paper/`：`PAPER_PRESETS` 四套预设是**唯一数据源**（后端只有 `PaperPreset` 枚举校验键，`test_paper_preset_parity.py` 解析这里的 TS 源码钉住两边键集合一致；
  `defaultPresetFor` 按学科/学段选默认）；`paper-numbering` 自动生成板块标题与分值说明；`paper-sheet-model` 的 `buildPaperSheetModel`/
  `buildOptionGrid`（图片选项按最大高宽比统一 `aspect-ratio`、共用材料分组、材料正文只在组前印一次）；`paper-items` 的
  `insertItems`/`moveUnit`/`moveToSection`/`redistribute`（初始分、材料整组移动、按预设重排）。黄金测试钉住四套预设逐字段等于旧实现。
- `answer/`：`planResize`（`imageResize.ts`）、`AutosaveScheduler`（**`flush()` 在最终保存失败时 reject，调用方必须 `try/catch` 后再交卷**）、
  `insertSymbol`（公式符号面板）、`diffDrafts`/`toggleChoice`。

> **14 D3（预设版本化）**：`paper/paper-preset-resolve.ts`——`resolvePreset(key, version, fetched)` 优先用 `GET /paper-presets` 拉回来的 `(key, version)` 定义，找不到（拉取失败 / 版本未知）回落内置 v1 常量，永不抛错；`latestPublishedVersion`/`latestPresets`/`newPaperSettingsFor` 供新卷用最新已发布版本。`PaperSettings.presetVersion?`（缺省 = 1）；`effectiveStyle(settings, preset?)`、`buildPaperSheetModel({ preset? })` 接受解析出来的预设。`PAPER_PRESETS` 仍是 v1 冻结常量，且与后端 `preset_v1.json` 由 `paper-preset-v1.test.ts`（前）+ `test_paper_preset_v1_json.py`（后）钉死一致；改了常量必须 `pnpm --filter @jianti/domain dump:paper-presets` 重新生成并提交 JSON。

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

**10d §1.1 的题目框与解析诊断**：`readingOrder.ts` 的每行另带 `yTop`/`yBottom`（字形上下沿，
由字号估算）与 `columnXStart`/`columnXEnd`（所在栏）；`parseQuestionsDetailed()` 在 `parseQuestions()`
的题目之外给出逐题 `spans`（每个 (页, 题面/答案区) 一个 0-100 百分比框）与 `diagnostics`
（`swallowed_question` / `unrecognized_anchor`，宽松题号正则 `LOOSE_QUESTION_ANCHOR_RE` 与锚点正则同在
`questionAnchors.ts`）。`PositionedLine` → 整卷 `LineSpan` 的换算统一走 `lineSpansForPage()`。框的几何（留白、同页延伸到下一块、
并上已归属图片）在 `pdf/regionBoxes.ts`；§三 的材料（`leading`/`instruction`/`between`，含「解析不再吞材料」）
规则在 `pdf/materials.ts`、编排在 `parseQuestions.ts::detectMaterials`。**上送 `textParseResult` 一律走
`pdf/textLayerDocument.ts::parseTextLayerDocument`**（切节 → 切题/材料/诊断 → 图片归属到题目或材料 → 框并图），
教师端 `buildTextParseResult.ts` 与 `scripts/run-path-a.ts` 共用它，保证两边上送的东西一致。真卷黄金测试见
`pdf/questionSpans.realPdf.test.ts`。

**页眉页脚不按「短 + 靠边」剔除**（10 份真卷的 5% 边距里没有一条真页眉，旧规则误删的 33 行全是选项 / 标签 /
分值）：逐页只剔边距里整行是页码形状的行（`readingOrder.ts::isPageNumberLine`）；跑页眉、「N/27」式页码由
`removeRepeatedPageFurniture` 在整卷拼接时（`textLayerDocument.ts::assembleTextLayerPages`）按「上下外缘、同高度、
≥ 3 页且 ≥ 半数页、原文相同或像页码」剔除。逐页上送的 `textLayer` 在渲染时就发出，只经过逐页那一层。

**10e §一 的图片分区**：`parseTextLayerDocument` 不再用 `associateImages.ts` 的「图片归起点不晚于它的最后一个主人」
（分不出题面区、答案区与答案区之后的空档，2021答案 第 12 页的短文图被绑给了第 10 题），改走
`pdf/imageZones.ts::classifyImageZones`：每张图用**垂直中心**与**原始文字行**比较（`parseQuestionsDetailed()` 新增的逐题
`layouts: QuestionLineLayout[]`，不用延伸过、并过图的题框——那会拿图自己证明图属于谁），分成 `inline`（题号行上）/
`question`（答案区之前）/ `answer`（答案区里，上送 `roleHint = "answer"`）/ `gap`（不归任何题，进顶层 `looseImages`，
形状见 10e §1.3）。空档三种来源：有答案区的题最后一行之后（`after_answer`）；没有答案区的题、且下一题题干带引用提示词
（`cued_next_stem`，词表 `REFERENCE_CUE_WORDS`，不带的照旧归上一题）；题目节节首（`section_leading`）。落在 10d 材料范围里
的仍归材料，非题目节里的丢弃；下一题带提示词时 `suggested = "after"`（只是建议，不自动绑）。框：`fitSpansToImages`
只收题面区的图，`regionBoxes.ts::retreatAboveImages` 把第 2 步只看文字、延伸过空档图的题面框收回到图之前。
十份真卷的空档图数（答案卷 1/3/3/1/3、试卷 1/4/1/1/1）与定点事实见 `pdf/imageZones.realPdf.test.ts`。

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
是教师端上传流程的职责，已在 `apps/teacher/src/features/upload` 落地（`docs/rebuild/10`）。

## 边界与约束

### 放什么 / 不放什么

| 放 | 不放 |
|---|---|
| 纯函数、常量表、枚举 | React 组件或 Hook（属于 `@jianti/ui`） |
| 与后端无关的计算逻辑 | 任何 `fetch`（属于 `@jianti/api-client`） |
| 前后端都需要、且必须一致的规则 | 从 OpenAPI 生成的类型（属于 `@jianti/api-client`） |

### 一致性提醒

`education-taxonomy`、`QuestionType`、`PAPER_PRESETS` 键这类数据**前后端各持一份**。以后端 OpenAPI 为准，用测试比对两边，避免悄悄分叉。

### 依赖

允许：`pdfjs-dist`（`pdf/` 子树专用，本身不依赖 React/框架）；其余模块零依赖
禁止：`react`、`@jianti/ui`、`@jianti/api-client`、任何 `apps/*`

## 相关文档

`docs/rebuild/08b`（双路解析）、`10d`/`10e`（题目框、图片分区）、`12`（卷面模型）、`13`（作答辅助）。
