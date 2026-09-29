// @vitest-environment happy-dom
/**
 * 布置对话框（docs/plan/13 Task 14）的验收钩子：含无答案题的试卷一打开就显示数量；不勾「我已知晓」布置按钮不可用；
 * 服务端 409 `assignment_missing_answers` 落到同一条提示；只列任教、未归档的班级；成功后 Toast + 跳到 `/assignments/:id`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { createQueryClient } from "@jianti/api-client";
import { clickEl, createUiMount, dialogByTitle, flushMotion, typeValue, type UiMounted } from "@jianti/ui/test-utils";

import { AssignDialog } from "./AssignDialog";
import {
  Harness,
  buttonIn,
  callsTo,
  installFetch,
  jsonResponse,
  makeAssignment,
  makeClass,
  makePreview,
  on,
  probe,
  problem,
  waitFor,
} from "./assignmentTestKit";

const PAPER = { id: "p-1", title: "方程与不等式周测" };

let mounted: UiMounted;
let client: QueryClient;
let onClose: ReturnType<typeof vi.fn>;

const dialog = () => dialogByTitle("布置为作业");
const submitButton = () => dialog().querySelector<HTMLButtonElement>(".assign-submit")!;
const missingNotice = () => dialog().querySelector<HTMLElement>(".assign-missing");
const classBox = (name: string) =>
  [...dialog().querySelectorAll<HTMLButtonElement>(".assign-class")].find((box) => box.textContent?.includes(name));
const ackBox = () => dialog().querySelector<HTMLButtonElement>(".assign-ack");

async function renderDialog(): Promise<void> {
  await mounted.render(
    <Harness client={client} entry="/papers" path="/papers">
      <AssignDialog paper={PAPER} onClose={onClose} />
    </Harness>,
  );
  await waitFor(() => callsTo("GET", "/api/assignments/preview").length > 0, "打开即请求预览");
  await waitFor(() => !dialog().textContent?.includes("正在检查试卷") && !dialog().textContent?.includes("正在加载班级"), "预览与班级加载完");
}

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  onClose = vi.fn();
  probe.path = "";
  installFetch();
  on("GET", "/api/classes", () =>
    jsonResponse([
      makeClass({ id: "c-1", name: "初二(3)班", studentCount: 42 }),
      makeClass({ id: "c-2", name: "初二(5)班", studentCount: 40, myRole: "assistant" }),
      // 学校管理员能看到但自己不任教的班（myRole 为空）、已归档的班：都不该出现在布置对话框里。
      makeClass({ id: "c-3", name: "初三(1)班", myRole: null }),
      makeClass({ id: "c-4", name: "去年的初一(2)班", archived: true }),
    ]),
  );
  on("GET", "/api/assignments/preview", () =>
    jsonResponse(makePreview({ missingAnswerCount: 2, missingAnswerNumbers: ["3", "7"], subjectiveCount: 4 })),
  );
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AssignDialog", () => {
  it("打开即调 preview：显示无答案题数量与主观题自动给分数量；标题默认卷名；文案不出现「AI」", async () => {
    await renderDialog();
    const previewCall = callsTo("GET", "/api/assignments/preview")[0]!;
    expect(previewCall.url.searchParams.get("paperId")).toBe("p-1");

    expect(missingNotice()?.textContent).toContain(
      "本卷有 2 道题没有标准答案，客观题将无法自动判分，需全部人工或自动给分后人工打分",
    );
    expect(missingNotice()?.textContent).toContain("第 3、7 题");
    expect(dialog().textContent).toContain("约 4 道主观题将自动给分");
    expect(dialog().querySelector<HTMLInputElement>("input.input")?.value).toBe("方程与不等式周测");
    expect(dialog().textContent).not.toMatch(/AI/);
  });

  it("只列任教且未归档的班级", async () => {
    await renderDialog();
    const names = [...dialog().querySelectorAll(".assign-class")].map((box) => box.textContent);
    expect(names).toEqual(["初二(3)班42 人", "初二(5)班40 人"]);
    expect(callsTo("GET", "/api/classes")[0]!.url.searchParams.get("includeArchived")).toBe("false");
  });

  it("有无答案题时不勾「我已知晓」布置按钮不可用；勾上后提交带 acknowledgeMissingAnswers，成功 Toast 并跳到批改台", async () => {
    on("POST", "/api/assignments", () => jsonResponse(makeAssignment({ id: "a-9", title: "周测（二）", code: "ABCD2345" }), 201));
    await renderDialog();

    expect(submitButton().disabled).toBe(true);
    await clickEl(classBox("初二(5)班"));
    await clickEl(classBox("初二(3)班"));
    expect(submitButton().disabled).toBe(true);

    await clickEl(ackBox());
    expect(submitButton().disabled).toBe(false);

    await typeValue(dialog().querySelector("input.input"), "周测（二）");
    await clickEl([...dialog().querySelectorAll('[role="radio"]')].find((radio) => radio.textContent === "拍照上传"));
    await clickEl(dialog().querySelector(".assign-partial"));
    await clickEl(submitButton());
    await waitFor(() => probe.path === "/assignments/a-9", "跳到批改台");

    expect(callsTo("POST", "/api/assignments")[0]!.body).toEqual({
      paperId: "p-1",
      title: "周测（二）",
      classIds: ["c-1", "c-2"], // 按列表顺序，不按勾选顺序（R16）
      dueAt: null,
      answerMode: "photo",
      partialCreditMultiple: true,
      retryEnabled: true,
      retryReveal: "after_published",
      retryQuestionMode: "original",
      acknowledgeMissingAnswers: true,
    });
    expect(document.body.querySelector(".ui-toasts")?.textContent).toContain("已布置「周测（二）」，作业码 ABCD2345");
  });

  it("交后重练分组：默认开、发布后公布、原题；改成交卷后立刻 + 换题，或关掉，提交体跟着变", async () => {
    on("GET", "/api/assignments/preview", () => jsonResponse(makePreview({ missingAnswerCount: 0, subjectiveCount: 0 })));
    on("POST", "/api/assignments", () => jsonResponse(makeAssignment({ id: "a-9" }), 201));
    await renderDialog();
    const retry = () => dialog().querySelector<HTMLElement>(".assign-retry")!;
    expect(retry().textContent).toContain("不计入作业成绩");
    const radio = (label: string) => [...retry().querySelectorAll('[role="radio"]')].find((r) => r.textContent === label);
    await clickEl(radio("交卷后立刻"));
    await clickEl(radio("换题"));
    await clickEl(classBox("初二(3)班"));
    await clickEl(submitButton());
    await waitFor(() => callsTo("POST", "/api/assignments").length === 1, "提交");
    expect(callsTo("POST", "/api/assignments")[0]!.body).toMatchObject({
      retryEnabled: true,
      retryReveal: "after_submit",
      retryQuestionMode: "swap",
    });
  });

  it("关掉交后重练：分组里的选项收起，提交 retryEnabled=false", async () => {
    on("GET", "/api/assignments/preview", () => jsonResponse(makePreview({ missingAnswerCount: 0, subjectiveCount: 0 })));
    on("POST", "/api/assignments", () => jsonResponse(makeAssignment({ id: "a-9" }), 201));
    await renderDialog();
    await clickEl(dialog().querySelector(".assign-retry [role=checkbox], .assign-retry button"));
    expect(dialog().querySelector(".assign-retry-options")).toBeNull();
    await clickEl(classBox("初二(3)班"));
    await clickEl(submitButton());
    await waitFor(() => callsTo("POST", "/api/assignments").length === 1, "提交");
    expect(callsTo("POST", "/api/assignments")[0]!.body).toMatchObject({ retryEnabled: false });
  });

  it("服务端 409 assignment_missing_answers 落到同一条提示：数量取 extra，清掉确认后按钮不可用，重新勾选后再提交", async () => {
    on("GET", "/api/assignments/preview", () => jsonResponse(makePreview({ missingAnswerCount: 0, subjectiveCount: 0 })));
    let attempt = 0;
    on("POST", "/api/assignments", () => {
      attempt += 1;
      return attempt === 1
        ? problem(409, "assignment_missing_answers", { missingAnswerCount: 1 })
        : jsonResponse(makeAssignment({ id: "a-2" }), 201);
    });
    await renderDialog();

    expect(missingNotice()).toBeNull();
    expect(dialog().textContent).not.toContain("主观题将自动给分");
    await clickEl(classBox("初二(3)班"));
    expect(submitButton().disabled).toBe(false);
    await clickEl(submitButton());
    await waitFor(() => missingNotice() !== null, "409 后出现无答案提示");

    expect(missingNotice()?.textContent).toContain("本卷有 1 道题没有标准答案，客观题将无法自动判分");
    expect(dialog().querySelector('[role="alert"]')).toBeNull(); // 不另起一条通用错误
    expect(callsTo("POST", "/api/assignments")[0]!.body).toMatchObject({ acknowledgeMissingAnswers: false });
    expect(submitButton().disabled).toBe(true);

    await clickEl(ackBox());
    await clickEl(submitButton());
    await waitFor(() => probe.path === "/assignments/a-2", "确认后布置成功");
    expect(callsTo("POST", "/api/assignments")[1]!.body).toMatchObject({ acknowledgeMissingAnswers: true });
  });

  it("截止时间换算成带时区的 ISO；其他错误按 code 给文案", async () => {
    on("GET", "/api/assignments/preview", () => jsonResponse(makePreview()));
    on("POST", "/api/assignments", () => problem(404, "not_found"));
    await renderDialog();
    await clickEl(classBox("初二(3)班"));
    await typeValue(dialog().querySelector('input[type="datetime-local"]'), "2099-10-08T18:30");
    await clickEl(submitButton());
    await waitFor(() => dialog().querySelector('[role="alert"]') !== null, "错误提示");

    expect(callsTo("POST", "/api/assignments")[0]!.body).toMatchObject({ dueAt: new Date("2099-10-08T18:30").toISOString() });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("作业或所选班级不存在，或你已不再任教该班级，请刷新后重试");
    expect(probe.path).toBe("/papers");
  });

  it("截止时间已过：就地提示，不发请求", async () => {
    on("GET", "/api/assignments/preview", () => jsonResponse(makePreview()));
    await renderDialog();
    await clickEl(classBox("初二(3)班"));
    await typeValue(dialog().querySelector('input[type="datetime-local"]'), "2001-01-01T08:00");
    await clickEl(submitButton());
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("截止时间已经过去，请重新选择");
    expect(callsTo("POST", "/api/assignments")).toHaveLength(0);
  });

  it("没有任教班级时提示去建班级，布置按钮不可用；取消调用 onClose", async () => {
    on("GET", "/api/classes", () => jsonResponse([makeClass({ myRole: null })]));
    on("GET", "/api/assignments/preview", () => jsonResponse(makePreview()));
    await renderDialog();
    expect(dialog().querySelector(".assign-no-class")?.textContent).toContain("还没有你任教的班级");
    expect(dialog().querySelector<HTMLAnchorElement>(".assign-no-class a")?.getAttribute("href")).toBe("/classes");
    expect(submitButton().disabled).toBe(true);

    await clickEl(buttonIn(dialog(), "取消"));
    await flushMotion();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
