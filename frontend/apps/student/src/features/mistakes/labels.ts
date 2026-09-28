import type { Mistake } from "@jianti/api-client";

/** 错题来源（`MistakeOut.source`）。接口只给来源类型，不给是哪份作业 / 哪次练习，所以只写「来自作业 / 练习」。 */
export const SOURCE_LABEL: Record<Mistake["source"], string> = { assignment: "来自作业", practice: "来自练习" };
