/**
 * 预设黄金测试：样式与板块数值逐字段等于旧 `lib/paper-templates.ts` 的对应模板
 * （`__golden__/paper-preset-golden.json`，由旧系统的一次性脚本生成（脚本随旧系统删除，见 tag `legacy-nextjs-final`），
 * 期望值不许手改）。黄金数据里的 `name` 是旧模板名，这里用新展示名覆盖后再比较——
 * 新旧名称的对应关系见 `docs/rebuild/12` 任务卡片。
 */
import { describe, expect, it } from "vitest";

import golden from "./__golden__/paper-preset-golden.json";
import { defaultPaperStyle } from "./paper-style";
import { PAPER_PRESETS, defaultPresetFor, effectiveStyle, newPaperSettings, presetByKey, type PaperPresetKey } from "./paper-presets";

const NEW_NAMES: Record<PaperPresetKey, string> = {
  zhongkao_math: "中考数学",
  gaokao_math: "高考数学",
  daily_homework: "日常作业",
  classroom_quiz: "课堂测试",
};

describe("PAPER_PRESETS", () => {
  it("逐字段等于黄金数据（name 用新展示名覆盖后比较）", () => {
    const actual = PAPER_PRESETS.map((preset) => ({ ...preset }));
    const expected = golden.presets.map((preset) => ({ ...preset, name: NEW_NAMES[preset.key as PaperPresetKey] }));
    expect(actual).toEqual(expected);
  });

  it("defaultPaperStyle 逐字段等于黄金数据", () => {
    expect(defaultPaperStyle).toEqual(golden.defaultStyle);
  });

  it("presetByKey 能按 key 取回预设", () => {
    expect(presetByKey("classroom_quiz").name).toBe("课堂测试");
  });
});

describe("defaultPresetFor", () => {
  it("数学 + 初中 → 中考数学", () => {
    expect(defaultPresetFor("数学", "middle")).toBe("zhongkao_math");
  });

  it("数学 + 高中 → 高考数学", () => {
    expect(defaultPresetFor("数学", "high")).toBe("gaokao_math");
  });

  it("英语 + 初中 → 课堂测试", () => {
    expect(defaultPresetFor("英语", "middle")).toBe("classroom_quiz");
  });
});

describe("newPaperSettings", () => {
  it("板块是预设板块的拷贝：改动它不影响常量", () => {
    const settings = newPaperSettings("数学", "middle");
    expect(settings.presetKey).toBe("zhongkao_math");
    expect(settings.sections).toEqual(presetByKey("zhongkao_math").sections);

    settings.sections[0]!.title = "改动过的标题";
    settings.sections[0]!.acceptedTypes.push("answer");
    settings.sections[0]!.scoreSequence.push(999);

    expect(presetByKey("zhongkao_math").sections[0]!.title).toBe("选择题");
    expect(presetByKey("zhongkao_math").sections[0]!.acceptedTypes).toEqual(["single", "multiple"]);
    expect(presetByKey("zhongkao_math").sections[0]!.scoreSequence).toEqual([]);
  });

  it("PAPER_PRESETS 本身是冻结的", () => {
    expect(Object.isFrozen(PAPER_PRESETS)).toBe(true);
    expect(Object.isFrozen(PAPER_PRESETS[0])).toBe(true);
    expect(Object.isFrozen(PAPER_PRESETS[0]!.sections)).toBe(true);
    expect(Object.isFrozen(PAPER_PRESETS[0]!.sections[0])).toBe(true);
  });

  it("显式传入 key 时使用指定预设", () => {
    const settings = newPaperSettings("英语", "middle", "daily_homework");
    expect(settings.presetKey).toBe("daily_homework");
    expect(settings.notice).toBe(presetByKey("daily_homework").notice);
  });
});

describe("effectiveStyle", () => {
  it("用 settings.columns 覆盖预设样式", () => {
    const settings = newPaperSettings("数学", "middle");
    expect(effectiveStyle(settings).columns).toBe(1);
    const style = effectiveStyle({ ...settings, columns: 2 });
    expect(style.columns).toBe(2);
    expect(style.pageSize).toBe(presetByKey("zhongkao_math").style.pageSize);
  });
});
