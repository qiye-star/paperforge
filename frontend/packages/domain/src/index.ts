/**
 * @jianti/domain — 前端共享纯逻辑。零依赖，不 import React、不取数。
 *
 * docs/rebuild/09 第六节落地：education-taxonomy / question-types / ordered-selection /
 * paper-draft / upload-concurrency 均已从旧系统 lib/*.ts 移植。
 */

export const JIANTI_DOMAIN_PACKAGE_READY = true;

export * from "./education-taxonomy";
export * from "./question-types";
export * from "./ordered-selection";
export * from "./paper-draft";
export * from "./upload-concurrency";

// 双路解析路径 A（08b）：文字层/内嵌图片的纯解析逻辑。浏览器上传流程（docs/rebuild/10）
// 在渲染页面时顺手调用它们，把结果发给后端。除 `pdf/extractImages.ts` 顶层 import
// `pdfjs-dist` 的 `OPS` 常量外均为纯函数；app 声明同版本 `pdfjs-dist` 后即可安全打包。
export * from "./pdf/readingOrder";
export * from "./pdf/parseSections";
// `pdf/parseQuestions.ts` 自己也导出一个 `QuestionType`，与 `./question-types` 的同名类型
// 取值完全相同（"single"|"multiple"|"fill"|"answer"）——`export *` 两条会产生重名冲突，
// 因此这里显式别名成 `ParsedQuestionType`，其余成员正常透出。
export {
  lineSpansForPage,
  parseQuestions,
  parseQuestionsDetailed,
  type AnswerSource,
  type LineBand,
  type LineSpan,
  type PageBreak,
  type ParseDiagnostic,
  type ParseDiagnosticKind,
  type ParseQuestionsResult,
  type ParsedMaterial,
  type ParsedOption,
  type ParsedQuestion,
  type QuestionLineLayout,
  type QuestionPart,
  type QuestionPartSpan,
  type QuestionSpan,
  type QuestionType as ParsedQuestionType,
} from "./pdf/parseQuestions";
export * from "./pdf/questionAnchors";
// 10d：材料识别规则、框几何（不透出 clamp/round3，免得与 review/boxMath 的同名函数冲突）、整卷流水线。
export * from "./pdf/materials";
export {
  boxForLines,
  extendToNextBlocks,
  fitSpansToImages,
  NEXT_BLOCK_GAP,
  retreatAboveImages,
  SPAN_X_PADDING,
  SPAN_Y_PADDING,
  type BlockPart,
  type SpanOwner,
} from "./pdf/regionBoxes";
export * from "./pdf/textLayerDocument";
// 10e：图片分区（题号行 / 题面 / 答案区 / 空档），空档里的图进 `looseImages`、不自动绑定。
export * from "./pdf/imageZones";
export * from "./pdf/extractImages";
export * from "./pdf/groupOptions";
export * from "./pdf/associateImages";
export * from "./pdf/coords";

// 教师端导入与审核（docs/rebuild/10，T10）：试卷/答案卷配对检测 + 题号归一化。
// 均为纯逻辑零 IO：前者驱动上传前的配对提示，后者是服务端
// `answer_matching.normalize_answer_number` 的客户端镜像（仅供绑定建议 UI）。
export * from "./paper-answer-pairing";
export * from "./answer-number-matching";

// 审核台的百分比框选数学（docs/rebuild/10 §2.3 的边界钳制、docs/plan/10 §3.3/§3.10）。
// 零 React/DOM，且被指针拖拽与数值微调输入框共用——放在这里而不是 apps/teacher，
// 才能让两边 import 到同一个实现（以及共用 `packages/domain` 已配好的 vitest）。
export * from "./review/boxMath";

// 10f §五（决策 43）：题目来源的两行文字（审核台「入库后合并」/「另见」、题库卡片、组卷已选题共用）。
export * from "./question-source";

// 组卷与打印（docs/rebuild/12）：预设（R1/R19/R21）、样式变量（R14/R15）、题号与分值文案（R5/R6）、
// 卷面渲染模型（R7/R12/R13/R25）、组卷条目的纯操作（R4/R7/R21）。
export * from "./paper/paper-style";
export * from "./paper/paper-presets";
export * from "./paper/paper-preset-resolve";
export * from "./paper/paper-numbering";
export * from "./paper/paper-sheet-model";
export * from "./paper/paper-items";

// 学生端作答（docs/rebuild/13 §4.5）：拍照压缩尺寸计划、草稿自动保存调度器、公式符号
// 面板、草稿差分与选项切换。均为零 IO 纯函数，计时器由调用方注入。
export * from "./answer/imageResize";
export * from "./answer/autosave";
export * from "./answer/mathSymbols";
export * from "./answer/answerDraft";

// 模型配置的价格/时间展示与模型列表拉取提示（教师端设置页与运营端模型池共用，14-FB2 从 apps/teacher 提升）。
export * from "./model/price";
export * from "./model/discoveryWarnings";
