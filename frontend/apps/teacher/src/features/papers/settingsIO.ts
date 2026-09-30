/**
 * 生成类型里 `scoreSequence` 可选（服务端恒给），领域模型要求必有，进入组卷/排版前统一补齐（docs/plan/12）。
 */
import type { components } from "@jianti/api-client";
import type { PaperSettings } from "@jianti/domain";

type PaperSettingsIO = components["schemas"]["PaperSettingsIO"];

export function settingsFromIO(io: PaperSettingsIO): PaperSettings {
  return {
    version: 1,
    presetKey: io.presetKey,
    presetVersion: io.presetVersion ?? 1,
    subject: io.subject,
    stage: io.stage,
    columns: io.columns,
    showCandidateInfo: io.showCandidateInfo,
    notice: io.notice,
    sections: io.sections.map((section) => ({
      id: section.id,
      title: section.title,
      acceptedTypes: section.acceptedTypes,
      defaultScore: section.defaultScore,
      scoreSequence: section.scoreSequence ?? [],
    })),
  };
}
