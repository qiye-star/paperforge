import { describe, expect, it } from "vitest";

import { formatDocumentEvent } from "./documentEventNotice";

const json = (value: unknown) => JSON.stringify(value);

describe("formatDocumentEvent", () => {
  it("phase 事件按后端真实的 stream_phase 取值翻译，并带上后端文案", () => {
    expect(formatDocumentEvent("phase", json({ kind: "phase", phase: "receiving", message: "已识别 3/12 题" }))).toBe(
      "进度：接收中 · 已识别 3/12 题",
    );
    expect(
      formatDocumentEvent("phase", json({ kind: "phase", phase: "finalizing", message: "整卷解析完成，正在核对题号与题量" })),
    ).toBe("进度：收尾中 · 整卷解析完成，正在核对题号与题量");
    expect(formatDocumentEvent("phase", json({ kind: "phase", phase: "retry_wait" }))).toBe("进度：等待自动重试");
    expect(
      formatDocumentEvent("phase", json({ kind: "phase", phase: "classifying", message: "正在识别学科与知识点标签" })),
    ).toBe("进度：识别学科与标签 · 正在识别学科与知识点标签");
  });

  it("未知阶段原样回显，不吞掉后端新加的值", () => {
    expect(formatDocumentEvent("phase", json({ phase: "analyzing" }))).toBe("进度：analyzing");
  });

  it("snapshot：作业已被领走但还没吐题时是「连接中」，排队时是「排队中」", () => {
    const base = { documentId: "d-1", phase: "queued", message: null, percent: 0, questionTotal: null };
    expect(formatDocumentEvent("snapshot", json({ ...base, jobStatus: "processing" }))).toBe("进度：连接中");
    expect(formatDocumentEvent("snapshot", json({ ...base, jobStatus: "queued" }))).toBe("进度：排队中");
  });

  it("snapshot：题量已知才显示百分比", () => {
    expect(
      formatDocumentEvent(
        "snapshot",
        json({ jobStatus: "processing", phase: "receiving", message: "已识别 5/10 题", percent: 50, questionTotal: 10 }),
      ),
    ).toBe("进度：接收中 50% · 已识别 5/10 题");
  });

  it("snapshot：已结束的作业不出提示（打开已识别完的文档不挂假实时消息）", () => {
    expect(formatDocumentEvent("snapshot", json({ jobStatus: "complete", phase: "complete", percent: 100 }))).toBe("");
    expect(formatDocumentEvent("snapshot", json({ jobStatus: "failed", phase: "error" }))).toBe("");
  });

  it("job 事件用 DocumentJobStatus 的真实取值，带尝试次数与失败原因", () => {
    expect(
      formatDocumentEvent("job", json({ kind: "job", status: "retry_wait", attempt: 2, last_error: "模型超时" })),
    ).toBe("等待自动重试 · 第 2 次尝试 · 模型超时");
    expect(formatDocumentEvent("job", json({ kind: "job", status: "processing", attempt: 0 }))).toBe("识别中");
  });

  it("question 事件：逐题「第 N 题 ✓」，百分比取后端给的值", () => {
    expect(
      formatDocumentEvent("question", json({ kind: "question", number: "7", completed_count: 7, total: 20, percent: 35 })),
    ).toBe("第 7 题 ✓ · 7/20（35%）");
    // 总题数还不知道时后端不发 total/percent。
    expect(formatDocumentEvent("question", json({ kind: "question", number: "1", completed_count: 1 }))).toBe(
      "第 1 题 ✓ · 已识别 1 题",
    );
  });

  it("done 事件", () => {
    expect(formatDocumentEvent("done", json({ kind: "done" }))).toBe("识别完成，正在刷新审核结果…");
  });

  it("畸形帧返回空串，不抛异常", () => {
    expect(formatDocumentEvent("phase", "{not json")).toBe("");
    expect(formatDocumentEvent("snapshot", "null")).toBe("");
  });
});
