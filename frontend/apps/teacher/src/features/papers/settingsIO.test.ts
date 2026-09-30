/**
 * `settingsFromIO`：`scoreSequence` 缺省补 `[]`，其余字段原样搬运（docs/plan/12）。
 */
import type { components } from "@jianti/api-client";
import { describe, expect, it } from "vitest";

import { settingsFromIO } from "./settingsIO";

type PaperSettingsIO = components["schemas"]["PaperSettingsIO"];

function io(overrides: Partial<PaperSettingsIO["sections"][number]> = {}): PaperSettingsIO {
  return {
    version: 1,
    presetKey: "zhongkao_math",
    subject: "数学",
    stage: "middle",
    columns: 2,
    showCandidateInfo: true,
    notice: "考试须知",
    sections: [
      {
        id: "choice",
        title: "选择题",
        acceptedTypes: ["single", "multiple"],
        defaultScore: 4,
        ...overrides,
      },
    ],
  };
}

describe("settingsFromIO", () => {
  it("scoreSequence 缺省 → []", () => {
    const result = settingsFromIO(io());
    const [section] = result.sections;
    expect(section?.scoreSequence).toEqual([]);
  });

  it("scoreSequence 有值 → 原样保留", () => {
    const result = settingsFromIO(io({ scoreSequence: [4, 5] }));
    const [section] = result.sections;
    expect(section?.scoreSequence).toEqual([4, 5]);
  });

  it("其余字段原样保留", () => {
    const source = io({ scoreSequence: [10, 12] });
    const result = settingsFromIO(source);
    expect(result).toEqual({
      version: 1,
      presetKey: "zhongkao_math",
      presetVersion: 1,
      subject: "数学",
      stage: "middle",
      columns: 2,
      showCandidateInfo: true,
      notice: "考试须知",
      sections: [
        {
          id: "choice",
          title: "选择题",
          acceptedTypes: ["single", "multiple"],
          defaultScore: 4,
          scoreSequence: [10, 12],
        },
      ],
    });
  });
});
