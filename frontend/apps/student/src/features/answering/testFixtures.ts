/** 学生端作业 / 作答测试的数据夹具（不依赖 DOM，node 环境的纯逻辑测试也能用）。 */
import type { MyAssignment, MySubmission } from "@jianti/api-client";

export function makeAssignment(over: Partial<MyAssignment> = {}): MyAssignment {
  return {
    assignmentId: "a-1",
    submissionId: "s-1",
    title: "一次函数 · 课时练习（二）",
    answerMode: "online",
    closed: false,
    pastDue: false,
    dueAt: null,
    maxScore: 100,
    status: "assigned",
    submittedAt: null,
    totalScore: null,
    questionCount: 10,
    answeredCount: 0,
    retryEnabled: false,
    ...over,
  };
}

type Item = MySubmission["items"][number];

export function makeItem(over: Partial<Item> & { questionId: string; type: Item["question"]["type"] }): Item {
  const { questionId, type, ...rest } = over;
  const choice = type === "single" || type === "multiple";
  return {
    questionId,
    position: 0,
    maxScore: 5,
    answer: { answeredAt: null, choiceKeys: null, images: [], text: null },
    question: {
      number: "1",
      type,
      stem: `题干 ${questionId}`,
      assets: [],
      material: null,
      options: choice
        ? [
            { key: "A", content: "第一象限" },
            { key: "B", content: "第二象限" },
            { key: "C", content: "第三象限" },
            { key: "D", content: "第四象限" },
          ]
        : [],
    },
    ...rest,
  };
}

export function makeSubmission(over: Partial<MySubmission> = {}): MySubmission {
  return {
    id: "s-1",
    title: "一次函数 · 课时练习（二）",
    answerMode: "both",
    closed: false,
    pastDue: false,
    dueAt: null,
    status: "in_progress",
    items: [
      makeItem({ questionId: "q-single", type: "single", position: 0 }),
      makeItem({ questionId: "q-multi", type: "multiple", position: 1 }),
      makeItem({ questionId: "q-fill", type: "fill", position: 2 }),
      makeItem({ questionId: "q-answer", type: "answer", position: 3, maxScore: 10 }),
    ],
    ...over,
  };
}

export const PRACTICE_OPTIONS = { mistakeCount: 0, stages: ["middle"], subjects: ["数学"], tags: [] };
