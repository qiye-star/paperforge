// frontend/packages/domain/src/paper/__golden__/make-paper-preset-golden.mjs
// 用法（仓库根，Node ≥ 22.6，type stripping）：
//   node frontend/packages/domain/src/paper/__golden__/make-paper-preset-golden.mjs > frontend/packages/domain/src/paper/__golden__/paper-preset-golden.json
// 旧 lib/paper-templates.ts 只有 import type，可被 Node 直接加载（2026-09-28 实测）。期望值不许手改。
const m = await import("../../../../../../lib/paper-templates.ts");
const keyOf = { "preset-middle-math-exam": "zhongkao_math", "preset-high-math-exam": "gaokao_math",
  "preset-homework": "daily_homework", "preset-quiz": "classroom_quiz" };
const stripNumeral = (title) => title.replace(/^[一二三四五六七八九十]+、/, "");
console.log(JSON.stringify({
  defaultStyle: m.defaultPaperStyle,
  presets: m.presetPaperTemplates.map((t) => ({
    key: keyOf[t.id], name: t.name, description: t.description,
    style: m.normalizePaperStyle(t.config.style), compact: t.config.compact,
    notice: t.config.notice, infoFields: t.config.infoFields,
    sections: t.config.sections.map((s) => ({ id: s.id, title: stripNumeral(s.title), acceptedTypes: s.acceptedTypes,
      defaultScore: s.defaultScore, scoreSequence: s.scoreSequence ?? [] })),
  })),
}, null, 2));
