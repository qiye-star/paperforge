/**
 * 09c §2.3、§2.4（决策 48）：模块色与类别色的取值。只给变量名 / 类名，颜色本身在 tokens.css。
 * 题型：@jianti/domain 目前只有四种；以后加「判断题」就补 judge: "olive"。其余一律石板。
 */
export type Hue = "blue" | "teal" | "violet" | "plum" | "olive" | "sky" | "slate";

const QUESTION_TYPE_HUE: Readonly<Record<string, Hue>> = { single: "blue", multiple: "violet", fill: "teal", answer: "plum" };

export function questionTypeHue(type: string): Hue {
  return QUESTION_TYPE_HUE[type] ?? "slate";
}

export const CONTENT_KIND_HUE = { questions_only: "blue", answers_only: "teal", with_answers: "violet" } as const satisfies Record<string, Hue>;
export const CONTENT_KIND_LABEL = { questions_only: "只有试题", answers_only: "只有答案", with_answers: "含答案" } as const;

/** `.k-<hue>`：浅底 + 同色字（base.css）。 */
export function hueClass(hue: Hue): string {
  return `k-${hue}`;
}

/** `--c-<hue>`：给 Select 的圆点等只要颜色变量名的地方。 */
export function hueVar(hue: Hue): string {
  return `--c-${hue}`;
}
