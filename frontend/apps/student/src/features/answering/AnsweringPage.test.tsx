// @vitest-environment happy-dom
/**
 * 作答页（Task 17 验收钩子）：选项切换与多选、自动保存 10 秒计时（假计时器）、刷新回填、第 4 张按钮禁用、
 * 10 MB 只查压缩之后（压缩前只在解码失败时提示打不开）、上传失败「重试」且 uploaded 时只调确认、
 * 确认步服务端校验失败不给重试、flush reject 时中止交卷、交卷对话框列未答题、只读态、
 * 文案无「AI」、DOM 无朱红令牌类。真 `createQueryClient()` + 全局打桩 `fetch`；`compressImage` 换成假实现。
 */
import { typeValue } from "@jianti/ui/test-utils";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AnsweringPage } from "./AnsweringPage";
import { compressImage } from "./compressImage";
import {
  $,
  $$,
  buttonByText,
  currentPath,
  installFetch,
  jsonResponse,
  makeItem,
  makeSubmission,
  mountAt,
  PRACTICE_OPTIONS,
  problem,
  settle,
  type FetchStub,
  type PageMount,
} from "./testHarness";

vi.mock("./compressImage", () => ({ compressImage: vi.fn() }));

const SUB = "/api/student/submissions/s-1";
let stub: FetchStub;
let page: PageMount | null = null;

function openPage(submission = makeSubmission()) {
  stub.on("GET", SUB, () => jsonResponse(submission));
  stub.on("GET", "/api/student/practice/options", () => jsonResponse(PRACTICE_OPTIONS));
  stub.on("POST", `${SUB}/start`, () => jsonResponse({ ...submission, status: "in_progress" }));
  stub.on("PUT", `${SUB}/answers`, () => jsonResponse({ savedAt: "2026-09-28T08:00:05Z" }));
  stub.on("POST", `${SUB}/submit`, () => jsonResponse({ status: "grading", autoScoredCount: 2, pendingCount: 2 }));
  return mountAt("/assignments/s-1", [
    { path: "/assignments/:submissionId", element: <AnsweringPage /> },
    { path: "/", element: <div data-probe="home" /> },
  ]);
}

function visibleCard(): HTMLElement {
  const slot = $$(".ans-card-slot").find((element) => !element.hidden);
  if (!slot) throw new Error("没有可见的题卡");
  return slot;
}

async function click(element: Element | null) {
  if (!element) throw new Error("元素不存在");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

async function goTo(index: number) {
  await click($(`[data-cell="${index}"]`));
}

function fakeFile(name: string, size: number, type = "image/jpeg"): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

async function chooseFile(card: HTMLElement, file: File) {
  const input = card.querySelector<HTMLInputElement>("[data-photo-input]");
  if (!input) throw new Error("没有文件输入框");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  stub = installFetch();
  window.localStorage.clear();
  vi.mocked(compressImage).mockResolvedValue({
    blob: new Blob([new Uint8Array(600 * 1024)], { type: "image/jpeg" }),
    width: 2000,
    height: 1500,
    contentType: "image/jpeg",
  });
});

afterEach(async () => {
  vi.useRealTimers();
  if (page) await page.unmount();
  page = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("作答页：选择题", () => {
  it("单选是 radiogroup，选中后切换过去；多选是复选框，可以选多个、再点取消", async () => {
    page = await openPage();
    await settle();

    const single = visibleCard();
    expect(single.querySelector('[role="radiogroup"]')).not.toBeNull();
    await click(single.querySelector('[data-option="A"]'));
    await click(single.querySelector('[data-option="C"]'));
    expect(single.querySelector('[data-option="A"]')?.getAttribute("aria-checked")).toBe("false");
    expect(single.querySelector('[data-option="C"]')?.getAttribute("aria-checked")).toBe("true");
    // 选中 = 字母外面画一笔圈题（只动 stroke-dashoffset 的 .st-loop.draw）。
    expect(single.querySelector('[data-option="C"] .st-loop.draw')).not.toBeNull();
    expect(single.querySelector('[data-option="A"] .st-loop')).toBeNull();

    await goTo(1);
    const multi = visibleCard();
    expect(multi.querySelector('[role="checkbox"]')).not.toBeNull();
    await click(multi.querySelector('[data-option="B"]'));
    await click(multi.querySelector('[data-option="D"]'));
    await click(multi.querySelector('[data-option="B"]'));
    expect(multi.querySelector('[data-option="B"]')?.getAttribute("aria-checked")).toBe("false");
    expect(multi.querySelector('[data-option="D"]')?.getAttribute("aria-checked")).toBe("true");
    // 答题卡跟着变：第 1、2 题已答。
    expect($('[data-cell="0"]')?.getAttribute("data-state")).toBe("done");
    expect($('[data-cell="1"]')?.getAttribute("data-state")).toBe("done");
    expect($('[data-cell="2"]')?.getAttribute("data-state")).toBe("todo");
    expect($("[data-progress]")?.textContent).toContain("已答 2 / 4");
  });
});

describe("作答页：草稿", () => {
  it("改动后满 10 秒才自动保存一次，只发变了的题；顶栏显示「已自动保存 hh:mm:ss」", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    page = await openPage();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    await click(visibleCard().querySelector('[data-option="B"]'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_900);
    });
    expect(stub.callsTo("PUT", `${SUB}/answers`)).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const puts = stub.callsTo("PUT", `${SUB}/answers`);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({ answers: [{ questionId: "q-single", choiceKeys: ["B"] }] });
    expect($("[data-save-status]")?.getAttribute("data-save-status")).toBe("saved");
    expect($("[data-save-status]")?.textContent).toMatch(/已自动保存 \d{2}:\d{2}:\d{2}/);

    // 没有新改动：再过 10 秒不会再存。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(stub.callsTo("PUT", `${SUB}/answers`)).toHaveLength(1);
  });

  it("刷新后从查询返回的 answer 回填：选项、填空、解答文字都在", async () => {
    const submission = makeSubmission({
      items: [
        makeItem({ questionId: "q-single", type: "single", answer: { answeredAt: "2026-09-28T07:59:00Z", choiceKeys: ["D"], images: [], text: null } }),
        makeItem({ questionId: "q-fill", type: "fill", answer: { answeredAt: null, choiceKeys: null, images: [], text: "$x=2$" } }),
        makeItem({ questionId: "q-answer", type: "answer", answer: { answeredAt: null, choiceKeys: null, images: [], text: "解：设 $y=kx+b$" } }),
      ],
    });
    page = await openPage(submission);
    await settle();

    expect(visibleCard().querySelector('[data-option="D"]')?.getAttribute("aria-checked")).toBe("true");
    await goTo(1);
    expect(visibleCard().querySelector<HTMLInputElement>("[data-blank]")?.value).toBe("$x=2$");
    // 实时预览走 MathText（KaTeX）。
    expect(visibleCard().querySelector("[data-preview] .math-inline")).not.toBeNull();
    await goTo(2);
    expect(visibleCard().querySelector<HTMLTextAreaElement>("[data-answer-text]")?.value).toBe("解：设 $y=kx+b$");
    expect($("[data-progress]")?.textContent).toContain("已答 3 / 3");
    // 没新存过：顶栏显示服务端最后一次保存的时间。
    expect($("[data-save-status]")?.textContent).toMatch(/已自动保存 \d{2}:\d{2}:\d{2}/);
  });

  it("填空按题干数空，每空一个输入框，按全角分号拼成一串保存；符号面板插入时自动包 $…$", async () => {
    const submission = makeSubmission({
      items: [makeItem({ questionId: "q-fill", type: "fill", question: { number: "7", type: "fill", stem: "k = ____，b = ____。", assets: [], material: null, options: [] } })],
    });
    page = await openPage(submission);
    await settle();

    const inputs = $$("[data-blank]") as HTMLInputElement[];
    expect(inputs).toHaveLength(2);
    await act(async () => {
      inputs[1]?.focus();
    });
    await click(buttonByText("π", visibleCard()));
    expect(inputs[1]?.value).toBe("$\\pi $");
    await typeValue(inputs[0], "2");
    await act(async () => {
      inputs[0]?.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      inputs[0]?.blur();
    });
    await settle();
    const puts = stub.callsTo("PUT", `${SUB}/answers`);
    expect(puts.at(-1)?.body).toEqual({ answers: [{ questionId: "q-fill", text: "2；$\\pi $" }] });
  });

  it("多空填空：第一空输入「x=1；y=2」不串位（全角分号换成半角）", async () => {
    const submission = makeSubmission({
      items: [makeItem({ questionId: "q-fill", type: "fill", question: { number: "7", type: "fill", stem: "k = ____，b = ____。", assets: [], material: null, options: [] } })],
    });
    page = await openPage(submission);
    await settle();

    const inputs = () => $$("[data-blank]") as HTMLInputElement[];
    await typeValue(inputs()[1], "3");
    await typeValue(inputs()[0], "x=1；y=2");
    expect(inputs().map((input) => input.value)).toEqual(["x=1;y=2", "3"]);
    await act(async () => {
      inputs()[0]?.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      inputs()[0]?.blur();
    });
    await settle();
    expect(stub.callsTo("PUT", `${SUB}/answers`).at(-1)?.body).toEqual({ answers: [{ questionId: "q-fill", text: "x=1;y=2；3" }] });
  });
});

describe("作答页：拍照", () => {
  function photoSubmission(images: number) {
    return makeSubmission({
      answerMode: "both",
      items: [
        makeItem({
          questionId: "q-answer",
          type: "answer",
          answer: {
            answeredAt: null,
            choiceKeys: null,
            text: null,
            images: Array.from({ length: images }, (_, i) => ({ key: `submissions/s-1/q-answer/${i}.jpg`, url: `http://img.test/${i}.jpg` })),
          },
        }),
      ],
    });
  }

  it("已经 3 张：「拍照或选图片」按钮禁用并说明", async () => {
    page = await openPage(photoSubmission(3));
    await settle();

    const add = visibleCard().querySelector<HTMLButtonElement>("[data-photo-add]");
    expect(add?.disabled).toBe(true);
    expect(add?.textContent).toContain("每题最多 3 张，已经满了");
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(3);
  });

  function stubUploadOk(key = "submissions/s-1/q-answer/0.jpg") {
    stub.on("POST", "/api/files/upload-url", () =>
      jsonResponse({ url: "http://minio.test/submissions", method: "POST", fields: {}, key, maxBytes: 10485760 }));
    stub.on("POST", "/submissions", () => jsonResponse({}, 204));
  }

  it("原图超过 10 MB 但压缩后够小：照常压缩并上传（10 MB 只查压缩之后）", async () => {
    page = await openPage(photoSubmission(0));
    stubUploadOk();
    stub.on("POST", `${SUB}/answers/q-answer/images`, () =>
      jsonResponse({ answeredAt: null, choiceKeys: null, text: null, images: [{ key: "submissions/s-1/q-answer/0.jpg", url: "http://img.test/0.jpg" }] }));
    await settle();

    await chooseFile(visibleCard(), fakeFile("big.png", 11 * 1024 * 1024, "image/png"));
    await settle(10);
    expect(compressImage).toHaveBeenCalledTimes(1);
    expect($("[data-photo-notice]")).toBeNull();
    expect(stub.callsTo("POST", "/api/files/upload-url")[0]?.body).toMatchObject({ size: 600 * 1024 });
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(1);
  });

  it("压缩后仍超过 10 MB：提示清楚，不上传", async () => {
    vi.mocked(compressImage).mockResolvedValueOnce({
      blob: new Blob([new Uint8Array(10 * 1024 * 1024 + 1)], { type: "image/jpeg" }),
      width: 2000,
      height: 1500,
      contentType: "image/jpeg",
    });
    page = await openPage(photoSubmission(0));
    await settle();

    await chooseFile(visibleCard(), fakeFile("huge.png", 30 * 1024 * 1024, "image/png"));
    await settle();
    expect($("[data-photo-notice]")?.textContent).toBe("这张图压缩后仍超过 10 MB，换一张或拍小一点");
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(0);
    expect($$("[data-photo]", visibleCard())).toHaveLength(0);
  });

  it("解码失败（压缩抛错）：提示「这张图片打不开」，不上传", async () => {
    vi.mocked(compressImage).mockRejectedValueOnce(new Error("decode failed"));
    page = await openPage(photoSubmission(0));
    await settle();

    await chooseFile(visibleCard(), fakeFile("broken.jpg", 1024));
    await settle();
    expect($("[data-photo-notice]")?.textContent).toBe("这张图片打不开，换一张试试");
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(0);
  });

  it("确认步服务端校验失败（image_dimension_mismatch）：按 code 提示，不给重试", async () => {
    page = await openPage(photoSubmission(0));
    stubUploadOk();
    stub.on("POST", `${SUB}/answers/q-answer/images`, () => problem(422, "image_dimension_mismatch"));
    await settle();

    await chooseFile(visibleCard(), fakeFile("photo.jpg", 1024 * 1024));
    await settle(10);
    expect(visibleCard().querySelector('[data-photo="failed"]')?.textContent).toContain("这张图片没通过检查");
    expect(visibleCard().querySelector("[data-photo-retry]")).toBeNull();
    expect(document.body.textContent).not.toContain("服务端文案");
  });

  it("确认步服务端 5xx：给「重试」，重试只重做确认", async () => {
    page = await openPage(photoSubmission(0));
    stubUploadOk();
    let confirmFails = true;
    stub.on("POST", `${SUB}/answers/q-answer/images`, () =>
      confirmFails
        ? problem(503, "internal_error")
        : jsonResponse({ answeredAt: null, choiceKeys: null, text: null, images: [{ key: "submissions/s-1/q-answer/0.jpg", url: "http://img.test/0.jpg" }] }));
    await settle();

    await chooseFile(visibleCard(), fakeFile("photo.jpg", 1024 * 1024));
    await settle(10);
    const retry = visibleCard().querySelector<HTMLButtonElement>("[data-photo-retry]");
    expect(retry).not.toBeNull();
    confirmFails = false;
    await click(retry);
    await settle(10);
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(1);
    expect(stub.callsTo("POST", "/submissions")).toHaveLength(1);
    expect(stub.callsTo("POST", `${SUB}/answers/q-answer/images`)).toHaveLength(2);
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(1);
  });

  it("确认时对象不在（upload_not_completed）：重试整张重传", async () => {
    page = await openPage(photoSubmission(0));
    stubUploadOk();
    let confirmFails = true;
    stub.on("POST", `${SUB}/answers/q-answer/images`, () =>
      confirmFails
        ? problem(409, "upload_not_completed")
        : jsonResponse({ answeredAt: null, choiceKeys: null, text: null, images: [{ key: "submissions/s-1/q-answer/0.jpg", url: "http://img.test/0.jpg" }] }));
    await settle();

    await chooseFile(visibleCard(), fakeFile("photo.jpg", 1024 * 1024));
    await settle(10);
    confirmFails = false;
    await click(visibleCard().querySelector("[data-photo-retry]"));
    await settle(10);
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(2);
    expect(stub.callsTo("POST", "/submissions")).toHaveLength(2);
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(1);
  });

  it("上传后第 3 张到位时按钮禁用；显示压缩前后体积", async () => {
    page = await openPage(photoSubmission(2));
    stub.on("POST", "/api/files/upload-url", () =>
      jsonResponse({ url: "http://minio.test/submissions", method: "POST", fields: {}, key: "submissions/s-1/q-answer/2.jpg", maxBytes: 10485760 }));
    stub.on("POST", "/submissions", () => jsonResponse({}, 204));
    stub.on("POST", `${SUB}/answers/q-answer/images`, () =>
      jsonResponse({
        answeredAt: null,
        choiceKeys: null,
        text: null,
        images: [0, 1, 2].map((i) => ({ key: `submissions/s-1/q-answer/${i}.jpg`, url: `http://img.test/${i}.jpg` })),
      }));
    await settle();

    await chooseFile(visibleCard(), fakeFile("photo.jpg", 3 * 1024 * 1024));
    await settle(10);
    const ticket = stub.callsTo("POST", "/api/files/upload-url")[0];
    expect(ticket?.body).toMatchObject({ purpose: "submission", index: 2, contentType: "image/jpeg" });
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(3);
    expect(visibleCard().querySelector<HTMLButtonElement>("[data-photo-add]")?.disabled).toBe(true);
    expect(visibleCard().querySelector("[data-photo-size]")?.textContent).toBe("3.0 MB → 600 KB");
  });

  it("确认那一步断网：出现「重试」；对象已经传上去（uploaded），重试只调确认，不再要票据、不再直传", async () => {
    page = await openPage(photoSubmission(0));
    stub.on("POST", "/api/files/upload-url", () =>
      jsonResponse({ url: "http://minio.test/submissions", method: "POST", fields: {}, key: "submissions/s-1/q-answer/0.jpg", maxBytes: 10485760 }));
    stub.on("POST", "/submissions", () => jsonResponse({}, 204));
    let confirmFails = true;
    stub.on("POST", `${SUB}/answers/q-answer/images`, (call) => {
      if (confirmFails) return Promise.reject(new TypeError("Failed to fetch"));
      expect(call.body).toEqual({ key: "submissions/s-1/q-answer/0.jpg", contentType: "image/jpeg", width: 2000, height: 1500 });
      return jsonResponse({ answeredAt: null, choiceKeys: null, text: null, images: [{ key: "submissions/s-1/q-answer/0.jpg", url: "http://img.test/0.jpg" }] });
    });
    await settle();

    await chooseFile(visibleCard(), fakeFile("photo.jpg", 2 * 1024 * 1024));
    await settle(10);
    const retry = visibleCard().querySelector<HTMLButtonElement>("[data-photo-retry]");
    expect(retry?.textContent).toContain("重试");
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(1);
    expect(stub.callsTo("POST", "/submissions")).toHaveLength(1);

    confirmFails = false;
    await click(retry);
    await settle(10);
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(1);
    expect(stub.callsTo("POST", "/submissions")).toHaveLength(1);
    expect(stub.callsTo("POST", `${SUB}/answers/q-answer/images`)).toHaveLength(2);
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(1);
  });

  it("直传那一步失败（还没传上去）：重试重新走票据 + 直传 + 确认", async () => {
    page = await openPage(photoSubmission(0));
    stub.on("POST", "/api/files/upload-url", () =>
      jsonResponse({ url: "http://minio.test/submissions", method: "POST", fields: {}, key: "submissions/s-1/q-answer/0.jpg", maxBytes: 10485760 }));
    let uploadFails = true;
    stub.on("POST", "/submissions", () => (uploadFails ? Promise.reject(new TypeError("Failed to fetch")) : jsonResponse({}, 204)));
    stub.on("POST", `${SUB}/answers/q-answer/images`, () =>
      jsonResponse({ answeredAt: null, choiceKeys: null, text: null, images: [{ key: "submissions/s-1/q-answer/0.jpg", url: "http://img.test/0.jpg" }] }));
    await settle();

    await chooseFile(visibleCard(), fakeFile("photo.jpg", 1024 * 1024));
    await settle(10);
    uploadFails = false;
    await click(visibleCard().querySelector("[data-photo-retry]"));
    await settle(10);
    expect(stub.callsTo("POST", "/api/files/upload-url")).toHaveLength(2);
    expect(stub.callsTo("POST", "/submissions")).toHaveLength(2);
    expect($$('[data-photo="done"]', visibleCard())).toHaveLength(1);
  });
});

describe("作答页：交卷", () => {
  it("有照片没传上去：失败的那张占名额直到移除；交卷对话框列出「第 N 题有 M 张照片没传上去」，可回去或仍然交卷", async () => {
    const submission = makeSubmission({
      answerMode: "both",
      items: [
        makeItem({ questionId: "q-single", type: "single", position: 0 }),
        makeItem({
          questionId: "q-answer",
          type: "answer",
          position: 1,
          answer: {
            answeredAt: null,
            choiceKeys: null,
            text: null,
            images: [0, 1].map((i) => ({ key: `submissions/s-1/q-answer/${i}.jpg`, url: `http://img.test/${i}.jpg` })),
          },
        }),
      ],
    });
    page = await openPage(submission);
    stub.on("POST", "/api/files/upload-url", () => problem(503, "internal_error"));
    await settle();
    await goTo(1);

    const add = () => visibleCard().querySelector<HTMLButtonElement>("[data-photo-add]");
    expect(add()?.textContent).toContain("还能加 1 张");
    await chooseFile(visibleCard(), fakeFile("photo.jpg", 1024 * 1024));
    await settle(10);
    expect(visibleCard().querySelector('[data-photo="failed"]')).not.toBeNull();
    // 失败的占位：满了（与「还能加」同一口径）。
    expect(add()?.disabled).toBe(true);
    expect(add()?.textContent).toContain("已经满了");

    await click($("[data-submit-open]"));
    const failed = $$("[data-failed-jump]", $('[role="dialog"]')!);
    expect(failed.map((button) => button.textContent)).toEqual(["第 2 题有 1 张照片没传上去"]);
    expect($('[role="dialog"] [data-dialog-confirm]')?.textContent).toContain("仍然交卷");
    // 回去重试：关掉对话框、跳到那道题。
    await click(failed[0]!);
    expect(visibleCard().querySelector("[data-question-card]")?.getAttribute("data-question-card")).toBe("q-answer");

    // 移除失败的那张：名额回来，交卷不再提示。
    await click(buttonByText("移除", visibleCard()));
    expect(add()?.disabled).toBe(false);
    expect(add()?.textContent).toContain("还能加 1 张");
    await click($("[data-submit-open]"));
    expect($("[data-failed-photos]")).toBeNull();
    expect($('[role="dialog"] [data-dialog-confirm]')?.textContent).toContain("确认交卷");
  });

  it("有失败照片时仍然交卷：照常交", async () => {
    page = await openPage(makeSubmission({ items: [makeItem({ questionId: "q-answer", type: "answer" })] }));
    stub.on("POST", "/api/files/upload-url", () => problem(503, "internal_error"));
    await settle();
    await chooseFile(visibleCard(), fakeFile("photo.jpg", 1024 * 1024));
    await settle(10);
    await click($("[data-submit-open]"));
    await click($('[role="dialog"] [data-dialog-confirm]'));
    await settle(5);
    expect(stub.callsTo("POST", `${SUB}/submit`)).toHaveLength(1);
  });

  it("交卷对话框列出未答题，点题号跳过去", async () => {
    page = await openPage();
    await settle();
    await click(visibleCard().querySelector('[data-option="A"]'));

    await click($("[data-submit-open]"));
    const dialog = $('[role="dialog"]');
    expect(dialog?.textContent).toContain("还有 3 道题没作答");
    const jumps = $$("[data-jump]", dialog!);
    expect(jumps.map((button) => button.textContent)).toEqual(["第 2 题", "第 3 题", "第 4 题"]);
    await click(jumps[1]!);
    expect(visibleCard().getAttribute("hidden")).toBeNull();
    expect(visibleCard().querySelector("[data-question-card]")?.getAttribute("data-question-card")).toBe("q-fill");
  });

  it("最后一次保存失败（flush reject）：提示「保存失败，请重试」并中止，不调交卷", async () => {
    page = await openPage();
    stub.on("PUT", `${SUB}/answers`, () => problem(500, "internal_error"));
    await settle();
    await click(visibleCard().querySelector('[data-option="B"]'));

    await click($("[data-submit-open]"));
    await click($('[role="dialog"] [data-dialog-confirm]'));
    await settle();
    expect($("[data-submit-error]")?.textContent).toBe("保存失败，请重试");
    expect(stub.callsTo("POST", `${SUB}/submit`)).toHaveLength(0);
    expect($("[data-submitted]")).toBeNull();
  });

  it("保存成功后交卷：页内显示「交上去了」（圈题绿勾），能回到作业", async () => {
    page = await openPage();
    await settle();
    await click(visibleCard().querySelector('[data-option="B"]'));

    await click($("[data-submit-open]"));
    await click($('[role="dialog"] [data-dialog-confirm]'));
    await settle();
    const puts = stub.callsTo("PUT", `${SUB}/answers`);
    const submits = stub.callsTo("POST", `${SUB}/submit`);
    expect(puts).toHaveLength(1);
    expect(submits).toHaveLength(1);
    expect(stub.calls.indexOf(puts[0]!)).toBeLessThan(stub.calls.indexOf(submits[0]!));
    const done = $("[data-submitted]");
    expect(done?.textContent).toContain("交上去了");
    expect(done?.querySelectorAll(".st-loop.draw")).toHaveLength(2);
    await click([...done!.querySelectorAll("a")].find((a) => a.textContent === "回到作业") ?? null);
    expect(currentPath()).toBe("/");
  });
});

describe("作答页：只读", () => {
  it("过了截止：只读提示、选项与输入框禁用、没有交卷按钮、不调开始作答", async () => {
    page = await openPage(makeSubmission({ status: "assigned", pastDue: true, dueAt: "2026-09-01T00:00:00Z" }));
    await settle();

    expect($("[data-readonly-reason]")?.getAttribute("data-readonly-reason")).toBe("assignment_past_due");
    expect($("[data-readonly-reason]")?.textContent).toContain("已经过了截止时间");
    expect(visibleCard().querySelector<HTMLButtonElement>('[data-option="A"]')?.disabled).toBe(true);
    expect($("[data-submit-open]")).toBeNull();
    expect(stub.callsTo("POST", `${SUB}/start`)).toHaveLength(0);
  });

  it("保存时服务端回 assignment_closed：切到只读并说明", async () => {
    page = await openPage();
    stub.on("PUT", `${SUB}/answers`, () => problem(409, "assignment_closed"));
    await settle();
    await click(visibleCard().querySelector('[data-option="B"]'));
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await settle();

    expect($("[data-readonly-reason]")?.getAttribute("data-readonly-reason")).toBe("assignment_closed");
    expect(visibleCard().querySelector<HTMLButtonElement>('[data-option="C"]')?.disabled).toBe(true);
    expect($("[data-submit-open]")).toBeNull();
  });

  it("未开始的作业进来会调一次开始作答", async () => {
    page = await openPage(makeSubmission({ status: "assigned" }));
    await settle();
    expect(stub.callsTo("POST", `${SUB}/start`)).toHaveLength(1);
  });
});

describe("作答页：倒计时到点（以服务端为准）", () => {
  it("本机到点：先 flush 草稿、再重取；服务端还收（时钟比本机慢）就不锁死，显示「已到截止时间」，交卷照常发", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: false });
    const dueAt = new Date(Date.now() + 5_000).toISOString();
    page = await openPage(makeSubmission({ dueAt }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await click(visibleCard().querySelector('[data-option="B"]'));
    const gets = stub.callsTo("GET", SUB).length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    // 到点：没等 10 秒自动保存，先存了一次；随后重取作答视图问服务端。
    expect(stub.callsTo("PUT", `${SUB}/answers`)).toHaveLength(1);
    expect(stub.callsTo("GET", SUB).length).toBeGreaterThan(gets);
    expect($("[data-countdown]")?.textContent).toContain("已到截止时间");
    expect($("[data-due-notice]")).not.toBeNull();
    expect($("[data-readonly-reason]")).toBeNull();
    expect(visibleCard().querySelector<HTMLButtonElement>('[data-option="A"]')?.disabled).toBe(false);

    vi.useRealTimers();
    await click($("[data-submit-open]"));
    await click($('[role="dialog"] [data-dialog-confirm]'));
    await settle(5);
    expect(stub.callsTo("POST", `${SUB}/submit`)).toHaveLength(1);
  });

  it("本机到点、服务端回 assignment_past_due：切只读", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], shouldAdvanceTime: false });
    const dueAt = new Date(Date.now() + 5_000).toISOString();
    page = await openPage(makeSubmission({ dueAt }));
    stub.on("PUT", `${SUB}/answers`, () => problem(409, "assignment_past_due"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    await click(visibleCard().querySelector('[data-option="B"]'));
    // 还没到点：不锁。
    expect($("[data-readonly-reason]")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(stub.callsTo("PUT", `${SUB}/answers`)).toHaveLength(1);
    expect($("[data-readonly-reason]")?.getAttribute("data-readonly-reason")).toBe("assignment_past_due");
    expect($("[data-submit-open]")).toBeNull();
  });
});

describe("作答页：文案与颜色边界", () => {
  it("全页文本不含「AI」；DOM 不出现朱红令牌类（attention）", async () => {
    page = await openPage(makeSubmission({ dueAt: new Date(Date.now() + 3 * 3600_000).toISOString() }));
    await settle();
    for (let index = 0; index < 4; index += 1) await goTo(index);
    await click($("[data-submit-open]"));

    expect(document.body.textContent).not.toContain("AI");
    expect(document.body.querySelectorAll('[class*="attention"]')).toHaveLength(0);
    // 快截止（< 6 小时）用琥珀。
    expect($("[data-countdown]")?.className).toContain("soon");
  });
});
