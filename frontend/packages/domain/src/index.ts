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
  parseQuestions,
  type AnswerSource,
  type LineSpan,
  type PageBreak,
  type ParsedOption,
  type ParsedQuestion,
  type QuestionSpan,
  type QuestionType as ParsedQuestionType,
} from "./pdf/parseQuestions";
export * from "./pdf/questionAnchors";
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
