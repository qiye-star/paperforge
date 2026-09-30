import { describe, expect, it } from "vitest";

import { buildPaperSheetModel } from "./paper-sheet-model";
import { latestPresets, latestPublishedVersion, newPaperSettingsFor, resolvePreset, type FetchedPreset } from "./paper-preset-resolve";
import { effectiveStyle, presetByKey, PAPER_PRESETS, type PaperSettings } from "./paper-presets";

function v2(key: "zhongkao_math" | "classroom_quiz", status = "published"): FetchedPreset {
  const base = presetByKey(key);
  const { key: _key, ...definition } = base;
  void _key;
  return {
    key,
    version: 2,
    status,
    definition: {
      ...definition,
      name: `${base.name} v2`,
      notice: "v2 注意事项",
      style: { ...base.style, marginTop: 30 },
      sections: [{ id: "only", title: "唯一板块", acceptedTypes: ["single"], defaultScore: 3, scoreSequence: [] }],
    },
  };
}

describe("resolvePreset", () => {
  it("优先用拉回来的 (key, version) 定义", () => {
    const preset = resolvePreset("zhongkao_math", 2, [v2("zhongkao_math")]);
    expect(preset.key).toBe("zhongkao_math");
    expect(preset.name).toBe("中考数学 v2");
    expect(preset.style.marginTop).toBe(30);
  });

  it("version 缺省 = 1：旧试卷解析出内置 v1，即使拉回来了 v2", () => {
    expect(resolvePreset("zhongkao_math", undefined, [v2("zhongkao_math")])).toBe(presetByKey("zhongkao_math"));
    expect(resolvePreset("zhongkao_math", 1, [v2("zhongkao_math")])).toBe(presetByKey("zhongkao_math"));
  });

  it("拉取失败 / 未拉到（fetched 为空）回落内置 v1，且不抛错", () => {
    expect(resolvePreset("classroom_quiz", 2, undefined)).toBe(presetByKey("classroom_quiz"));
    expect(resolvePreset("classroom_quiz", 2, [])).toBe(presetByKey("classroom_quiz"));
    expect(resolvePreset("classroom_quiz", 99, [v2("zhongkao_math")])).toBe(presetByKey("classroom_quiz"));
  });

  it("拉回来的 v1 也被采用（后端播种的 v1 与内置一致，见 paper-preset-v1.test.ts）", () => {
    const { key, ...definition } = presetByKey("classroom_quiz");
    const fetched: FetchedPreset = { key, version: 1, definition: { ...definition, name: "改过名的 v1" } };
    expect(resolvePreset("classroom_quiz", 1, [fetched]).name).toBe("改过名的 v1");
  });
});

describe("latestPublishedVersion / latestPresets", () => {
  it("取最大的已发布版本；已停用与草稿不算；没有 = 1", () => {
    expect(latestPublishedVersion("zhongkao_math", undefined)).toBe(1);
    expect(latestPublishedVersion("zhongkao_math", [v2("zhongkao_math")])).toBe(2);
    expect(latestPublishedVersion("zhongkao_math", [v2("zhongkao_math", "retired")])).toBe(1);
    expect(latestPublishedVersion("zhongkao_math", [v2("zhongkao_math", "draft")])).toBe(1);
    expect(latestPublishedVersion("classroom_quiz", [v2("zhongkao_math")])).toBe(1);
  });

  it("latestPresets 保持四套的固定顺序，未覆盖的键用内置", () => {
    const list = latestPresets([v2("zhongkao_math")]);
    expect(list.map((preset) => preset.key)).toEqual(PAPER_PRESETS.map((preset) => preset.key));
    expect(list[0]!.name).toBe("中考数学 v2");
    expect(list[3]).toBe(presetByKey("classroom_quiz"));
  });
});

describe("newPaperSettingsFor", () => {
  it("新卷用最新已发布版本的板块/注意事项，并记录版本", () => {
    const settings = newPaperSettingsFor("数学", "middle", undefined, [v2("zhongkao_math")]);
    expect(settings.presetKey).toBe("zhongkao_math");
    expect(settings.presetVersion).toBe(2);
    expect(settings.notice).toBe("v2 注意事项");
    expect(settings.sections.map((section) => section.id)).toEqual(["only"]);
  });

  it("没有拉到任何预设 = 内置 v1、presetVersion 记为 1", () => {
    const settings = newPaperSettingsFor("数学", "middle", undefined, undefined);
    expect(settings.presetVersion).toBe(1);
    expect(settings.sections).toEqual(presetByKey("zhongkao_math").sections);
  });
});

describe("按记录的版本排版", () => {
  const settings: PaperSettings = {
    version: 1,
    presetKey: "zhongkao_math",
    subject: "数学",
    stage: "middle",
    columns: 1,
    showCandidateInfo: true,
    notice: "",
    sections: [{ id: "A", title: "A", acceptedTypes: ["single"], defaultScore: 5, scoreSequence: [] }],
  };

  it("effectiveStyle 用传入的预设；不传 = 内置 v1", () => {
    const preset = resolvePreset("zhongkao_math", 2, [v2("zhongkao_math")]);
    expect(effectiveStyle(settings, preset).marginTop).toBe(30);
    expect(effectiveStyle(settings).marginTop).toBe(presetByKey("zhongkao_math").style.marginTop);
  });

  it("buildPaperSheetModel 的 style 随传入的预设变化", () => {
    const base = { title: "t", subtitle: "", settings, items: [], materials: [], variant: "student" as const };
    const v1Model = buildPaperSheetModel(base);
    const v2Model = buildPaperSheetModel({ ...base, preset: resolvePreset("zhongkao_math", 2, [v2("zhongkao_math")]) });
    expect(v1Model.style.marginTop).toBe(presetByKey("zhongkao_math").style.marginTop);
    expect(v2Model.style.marginTop).toBe(30);
  });
});
