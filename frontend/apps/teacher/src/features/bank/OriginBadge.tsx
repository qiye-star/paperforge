/**
 * 题目的范围徽标（14 D4）：`visibility = "school"` → 「校本」，`"public"` → 「公共」；私人题不标。
 * 用类别色（`k-teal` / `k-sky`，09c §2.4），不是红色——红圈只表示「需要老师处理」。题库卡片、组卷已选题、组卷选题栏共用。
 *
 * 服务端目前没有在卡片上返回创建者（`BankQuestionOut` 无 creator 字段），所以这里只标范围；以后契约补了创建者，
 * 在这里加一个可选 `creator` 属性即可，调用方不用动。
 */
import { hueClass } from "@jianti/ui";

import type { components } from "@jianti/api-client";

type Visibility = components["schemas"]["QuestionVisibility"];

const ORIGIN: Readonly<Record<Exclude<Visibility, "private">, { label: string; hue: "teal" | "sky"; title: string }>> = {
  school: { label: "校本", hue: "teal", title: "本校教师共享的题目" },
  public: { label: "公共", hue: "sky", title: "平台公共题库的题目" },
};

export interface OriginBadgeProps {
  visibility: Visibility;
  className?: string;
}

export function OriginBadge({ visibility, className }: OriginBadgeProps) {
  if (visibility === "private") return null;
  const origin = ORIGIN[visibility];
  return (
    <span
      className={["tag", "origin-badge", hueClass(origin.hue), className].filter(Boolean).join(" ")}
      data-origin-badge={visibility}
      title={origin.title}
    >
      {origin.label}
    </span>
  );
}
