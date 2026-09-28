import { describe, expect, it } from "vitest";

import { makeAssignment } from "../answering/testFixtures";
import { formatDayTime, formatRemaining, isDueSoon, nearestDue, sortAssignments } from "./assignmentView";

const NOW = new Date(2026, 8, 28, 15, 0, 0);

function at(hours: number): string {
  return new Date(NOW.getTime() + hours * 3600_000).toISOString();
}

describe("作业首页规则", () => {
  it("最近要交：只看还能作答的，截止早的优先，没有截止时间排最后", () => {
    const list = [
      makeAssignment({ submissionId: "none", dueAt: null }),
      makeAssignment({ submissionId: "late", dueAt: at(40) }),
      makeAssignment({ submissionId: "closed", dueAt: at(1), closed: true }),
      makeAssignment({ submissionId: "early", dueAt: at(5), status: "in_progress" }),
    ];
    expect(nearestDue(list)?.submissionId).toBe("early");
    expect(nearestDue([makeAssignment({ status: "grading" })])).toBeNull();
    expect(sortAssignments(list).map((a) => a.submissionId)).toEqual(["early", "late", "none", "closed"]);
  });

  it("快截止 = 剩不到 6 小时", () => {
    expect(isDueSoon(makeAssignment({ dueAt: at(5.9) }), NOW)).toBe(true);
    expect(isDueSoon(makeAssignment({ dueAt: at(6.1) }), NOW)).toBe(false);
    expect(isDueSoon(makeAssignment({ dueAt: at(-1) }), NOW)).toBe(false);
  });

  it("截止与剩余时间的说法", () => {
    expect(formatDayTime(new Date(2026, 8, 28, 21, 0).toISOString(), NOW)).toBe("今天 21:00");
    expect(formatDayTime(new Date(2026, 8, 29, 18, 0).toISOString(), NOW)).toBe("明天 18:00");
    expect(formatDayTime(new Date(2026, 9, 3, 8, 5).toISOString(), NOW)).toBe("10月3日 08:05");
    expect(formatRemaining((5 * 60 + 12) * 60_000)).toBe("还剩 5 小时 12 分");
    expect(formatRemaining(40 * 60_000)).toBe("还剩 40 分");
    expect(formatRemaining(3 * 86_400_000)).toBe("还剩 3 天");
    expect(formatRemaining(0)).toBeNull();
  });
});
