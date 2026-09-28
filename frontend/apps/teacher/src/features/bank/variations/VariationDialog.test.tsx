// @vitest-environment happy-dom
/**
 * `VariationDialog`（Task 16）——Approach A：`@jianti/api-client` 的 `generateVariations`/`fetchVariationRunByKey`
 * 与两个 mutation hook、`useModelProfiles` 换成可控的假实现；轮询走真 `QueryClient` + fake timers（1500 ms 一次）。
 *
 * 09c（Task 10）：外层换成 `@jianti/ui` 的共用 `Dialog`，5 处下拉换成 `Select`——
 * - 挂载改用 `createUiMount`（自动包 `<UiProviders motionFeatures={domMax}>`，`Dialog`/`Select`/`LoopMark`/
 *   `StatusMark` 都要用到动画特性）；`Dialog`/`Select` 挂到 `document.body`（portal），`$` 改成
 *   `document.querySelector`，不再用 `mounted.container`；
 * - 原生 `<select>` 的查法（`chooseOption` 按值选）换成 `@jianti/ui/test-utils` 的 `pickOption`/`readOptions`/
 *   `expectSelectValue`（按可见文字）；
 * - `Dialog` 的关闭三件套（Esc / 点遮罩 / 右上角）由 `Dialog` 自己接管：Esc 监听在 `document` 上（不是原来
 *   手写监听的 `window`），点遮罩是 `.ui-scrim` 的 `click`（不是原来手写的 `.variation-dialog-backdrop` 的
 *   `mousedown`）；`dismissible`/`hideClose` 按 `busy`（忙碌：运行中 / 采用中 / 放弃中 / 查重放中）而不是按
 *   `active`（离开编辑态就算，含审阅态）——`hasCandidates` 时 `active` 为真但并不忙碌，Esc/点遮罩仍要能触发
 *   「放弃本批」，逐条对照下面「关闭」一节的用例；
 *   `hideClose` 时右上角关闭按钮不渲染（不是原来的「渲染但 disabled」），断言相应改成查不到该按钮；
 * - 打开时的默认焦点交给 `Dialog`（没给 `initialFocus` 时落在内容区第一个可聚焦元素，这里是「独立审校」按钮），
 *   不再是对话框容器本身；
 * - 面板 className 多了 `Dialog` 自己拼的 `ui-dialog ui-dialog-{size}` 前缀。
 *
 * 断言：默认参数；quick 模式隐藏审校下拉；提交体字段与 `idempotencyKey` 格式（`crypto.randomUUID()`）；
 * 进度条的当前步来自轮询到的真实阶段；409 进行中保留键继续轮询；失败文案按 code；网络失败后 **30 s**（按时间：
 * 每次轮询都很慢、或者浏览器离线一次都发不出去也一样）→「网络中断，请重试」，这时参数锁定、只能原样重试（同一个键、
 * 同样的参数）；失败后换了键的重试参数照常可改；关闭 / Esc / 点背景的规则；对外报告「已发出请求」（`onActiveChange`）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { QueryClientProvider, onlineManager, type QueryClient } from "@tanstack/react-query";

import { ApiError, createQueryClient, type ModelProfile, type VariationRunOut } from "@jianti/api-client";
import { createUiMount, findSelect, pickOption, readOptions, expectSelectValue, type UiMounted } from "@jianti/ui/test-utils";

import { buttonByText, click, typeInto } from "../../settings/shared/domTestUtils";
import { makeQuestion } from "../bankFixtures";
import { makeRun, makeRunningRun } from "./variationFixtures";
import { IDEMPOTENCY_KEY_PATTERN, REPLAY_CHECK_TIMEOUT_MS } from "./variationRunMachine";
import { VariationDialog } from "./VariationDialog";

const h = vi.hoisted(() => ({
  profiles: { items: [] as unknown[], defaultProfileId: null as string | null },
  generate: vi.fn(),
  fetchByKey: vi.fn(),
  accept: vi.fn(),
  discard: vi.fn(),
}));

vi.mock("@jianti/api-client", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@jianti/api-client");
  return {
    ...actual,
    generateVariations: (...args: unknown[]) => h.generate(...args),
    fetchVariationRunByKey: (...args: unknown[]) => h.fetchByKey(...args),
    useModelProfiles: () => ({ data: h.profiles, isLoading: false, isError: false }),
    useAcceptVariationCandidates: () => ({ isPending: false, mutateAsync: (variables: unknown) => h.accept(variables) }),
    useDiscardVariationRun: () => ({ isPending: false, mutateAsync: (variables: unknown) => h.discard(variables) }),
  };
});

function profile(id: string, displayName: string, enabled = true): ModelProfile {
  return { id, displayName, enabled } as unknown as ModelProfile;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

let mounted: UiMounted;
let client: QueryClient;
const onClose = vi.fn();
const onAccepted = vi.fn();
const onDiscarded = vi.fn();
const onActiveChange = vi.fn();

beforeEach(() => {
  mounted = createUiMount();
  client = createQueryClient();
  h.profiles = { items: [], defaultProfileId: null };
  for (const fn of [h.generate, h.fetchByKey, h.accept, h.discard, onClose, onAccepted, onDiscarded, onActiveChange]) fn.mockReset();
  h.fetchByKey.mockResolvedValue(null);
});

afterEach(async () => {
  await mounted.unmount();
  client.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

async function renderDialog(stem = "3. 已知函数 $f(x)=x^2$，求最小值") {
  await mounted.render(
    <QueryClientProvider client={client}>
      <VariationDialog
        question={makeQuestion({ id: "q-1", stem, number: "3" })}
        onClose={onClose}
        onAccepted={onAccepted}
        onDiscarded={onDiscarded}
        onActiveChange={onActiveChange}
      />
    </QueryClientProvider>,
  );
}

/** `Dialog`/`Select` 挂在 `document.body`（portal），一律从 `document` 查。 */
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);

/** `findSelect` 找不到会抛错；这里包一层给「不存在」场景用（如 quick 模式下没有审校模型下拉）。 */
function findSelectOrNull(name: string): HTMLButtonElement | null {
  try {
    return findSelect(name);
  } catch {
    return null;
  }
}

function qualityButton(label: string): HTMLButtonElement | undefined {
  return buttonByText($(".variation-quality")!, label);
}

/**
 * fake timers + 假的 `performance.now()`：hook 的看门狗用单调时钟，vitest 默认只假 `Date`，不加 `performance`
 * 的话推进 30 s 时 `performance.now()` 几乎不动。
 */
function installFakeClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date", "performance"],
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** 真定时器下让 promise 链跑完。 */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const textareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;

async function typeIntoTextarea(element: Element | null, value: string): Promise<void> {
  if (!(element instanceof HTMLTextAreaElement)) throw new Error("typeIntoTextarea: 不是 textarea");
  await act(async () => {
    textareaValue.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function activeStep(): string | null {
  return $('.variation-workflow-loading li[aria-current="step"]')?.textContent ?? null;
}

function postedBody(call = 0): Record<string, unknown> {
  return h.generate.mock.calls[call]![1] as Record<string, unknown>;
}

/** `.form-error` 现在挂在 `.ui-dialog-body` 里（`.variation-dialog` 的孙元素，不再是直接子元素）。 */
function formError(): string | null {
  return $(".variation-dialog .form-error")?.textContent ?? null;
}

/** `Dialog` 的 Esc 监听在 `document` 上（不是 `window`）。 */
async function pressEscape(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
}

/** 点遮罩：`Dialog` 的 `.ui-scrim` 监听的是 `click`（不是原来手写的 `mousedown`）。 */
async function clickScrim(): Promise<void> {
  await act(async () => {
    $(".ui-scrim")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("参数表单", () => {
  it("默认：独立审校 / 难度相近 / 2 道 / 按需生成题图 / 默认模型；标题、原题预览（去掉题号）、焦点落在第一个可聚焦控件上", async () => {
    h.profiles = { items: [profile("p-1", "通义千问"), profile("p-2", "停用的", false), profile("p-3", "DeepSeek")], defaultProfileId: "p-1" };
    await renderDialog();

    const dialog = $('[role="dialog"]')!;
    expect(dialog.className).toBe("ui-dialog ui-dialog-md variation-dialog");
    expect($("#" + dialog.getAttribute("aria-labelledby"))?.textContent).toBe("生成变式题");
    // 没给 initialFocus 时，Dialog 默认落在内容区第一个可聚焦元素——这里是「独立审校」质量模式按钮。
    expect(document.activeElement).toBe(qualityButton("独立审校"));
    expect($(".variation-source p")?.textContent).not.toMatch(/^3\./);
    expect($(".variation-source p")?.textContent).toContain("已知函数");

    expect(qualityButton("独立审校")?.className).toBe("active");
    expect(qualityButton("独立审校")?.textContent).toContain("推荐");
    expect(qualityButton("快速生成")?.className).toBe("");
    expectSelectValue("难度", "难度相近");
    expect(await readOptions("难度")).toEqual(["更简单", "难度相近", "更有挑战", "由易到难"]);
    expectSelectValue("数量", "2 道");
    expect(await readOptions("数量")).toEqual(["1 道", "2 道", "3 道"]);
    expectSelectValue("题图工具", "按需生成题图（推荐）");
    expect(await readOptions("题图工具")).toEqual(["按需生成题图（推荐）", "无需题图，改写为纯文字题"]);
    // 命题模型：「默认模型」+ 启用的配置（停用的不列）。
    expectSelectValue("命题模型", "默认模型");
    expect(await readOptions("命题模型")).toEqual(["默认模型", "通义千问", "DeepSeek"]);
    expect(await readOptions("审校模型")).toEqual(["与命题模型相同，但使用独立上下文", "通义千问", "DeepSeek"]);
    expect($<HTMLInputElement>('input[name="focus"]')?.maxLength).toBe(120);
    expect($<HTMLTextAreaElement>('textarea[name="instructions"]')?.maxLength).toBe(500);
    expect($(".variation-dialog > footer p")?.textContent).toBe("默认采用固定双 Agent 流程，避免自由对话带来的成本与不确定性。");
  });

  it("快速生成：隐藏审校模型下拉，底注换成快速模式的提示", async () => {
    await renderDialog();
    expect(findSelectOrNull("审校模型")).not.toBeNull();

    await click(qualityButton("快速生成"));

    expect(qualityButton("快速生成")?.className).toBe("active");
    expect(findSelectOrNull("审校模型")).toBeNull();
    expect(findSelectOrNull("命题模型")).not.toBeNull();
    expect($(".variation-dialog > footer p")?.textContent).toBe("快速模式成本更低，建议老师更仔细核对答案。");
  });

  it("提交体：全部字段 + idempotencyKey（crypto.randomUUID()，36 位、满足后端正则）", async () => {
    h.profiles = { items: [profile("p-1", "通义千问"), profile("p-3", "DeepSeek")], defaultProfileId: null };
    h.generate.mockReturnValue(new Promise(() => {}));
    await renderDialog();

    await pickOption("难度", "更有挑战");
    await pickOption("数量", "3 道");
    await pickOption("题图工具", "无需题图，改写为纯文字题");
    await pickOption("命题模型", "通义千问");
    await pickOption("审校模型", "DeepSeek");
    await typeInto($('input[name="focus"]'), "改为生活情境");
    await typeIntoTextarea($('textarea[name="instructions"]'), "数值保持整数");
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));

    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.generate.mock.calls[0]![0]).toBe("q-1");
    const body = postedBody();
    expect(body).toEqual({
      count: 3,
      difficulty: "harder",
      focus: "改为生活情境",
      instructions: "数值保持整数",
      qualityMode: "reviewed",
      diagramMode: "never",
      generatorProfileId: "p-1",
      reviewerProfileId: "p-3",
      idempotencyKey: body.idempotencyKey,
    });
    expect(body.idempotencyKey).toHaveLength(36);
    expect(body.idempotencyKey).toMatch(IDEMPOTENCY_KEY_PATTERN);
  });

  it("快速模式提交：reviewerProfileId 为 null（即使之前选过），默认模型 → generatorProfileId 为 null", async () => {
    h.profiles = { items: [profile("p-1", "通义千问")], defaultProfileId: null };
    h.generate.mockReturnValue(new Promise(() => {}));
    await renderDialog();

    await pickOption("审校模型", "通义千问");
    await click(qualityButton("快速生成"));
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));

    expect(postedBody()).toMatchObject({ qualityMode: "quick", generatorProfileId: null, reviewerProfileId: null, count: 2 });
  });
});

describe("运行中：阶段订阅", () => {
  it("当前步来自轮询到的真实阶段；POST 返回后进入候选审阅", async () => {
    installFakeClock();
    const post = deferred<{ run: VariationRunOut; cached: boolean }>();
    h.generate.mockReturnValue(post.promise);
    const polls: Array<VariationRunOut | null> = [null, makeRunningRun("generating"), makeRunningRun("validating"), makeRunningRun("reviewing")];
    h.fetchByKey.mockImplementation(async () => (polls.length > 0 ? polls.shift()! : makeRunningRun("reviewing")));
    await renderDialog();

    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    expect($(".variation-form")).toBeNull();
    expect($(".variation-workflow-loading strong")?.textContent).toBe("正在生成并独立审校…");
    expect($(".variation-workflow-loading > p")?.textContent).toBe("页面会保留本次请求标识；即使网络短暂中断，重试也不会重复生成。");
    expect(activeStep()).toBeNull(); // 第一次轮询：运行还没建好
    expect(buttonByText($(".variation-dialog > footer")!, "取消")?.disabled).toBe(true);
    // 运行中（busy）：Dialog 的 hideClose 生效，右上角关闭按钮不渲染。
    expect($<HTMLButtonElement>('header button[aria-label="关闭"]')).toBeNull();

    await advance(1500);
    expect(activeStep()).toContain("命题 Agent 生成冗余候选");
    await advance(1500);
    expect(activeStep()).toContain("规则检查结构、重复与格式");
    expect($(".variation-workflow-loading li")?.className).toBe("done");
    await advance(1500);
    expect(activeStep()).toContain("审校 Agent 独立求解并修订");

    // 轮询按键查：键就是 POST 里的 idempotencyKey。
    expect(h.fetchByKey.mock.calls.every(([key]) => key === postedBody().idempotencyKey)).toBe(true);

    post.resolve({ run: makeRun(), cached: false });
    await advance(0);
    expect($('[role="dialog"]')?.className).toBe("ui-dialog ui-dialog-lg variation-dialog reviewing");
    expect($("#" + $('[role="dialog"]')!.getAttribute("aria-labelledby"))?.textContent).toBe("核对变式题候选");

    // 进入审阅后不再轮询。
    const pollCount = h.fetchByKey.mock.calls.length;
    await advance(6000);
    expect(h.fetchByKey.mock.calls.length).toBe(pollCount);
  });

  it("快速模式：第 3 步显示「已选择快速模式」并跳过", async () => {
    installFakeClock();
    h.generate.mockReturnValue(new Promise(() => {}));
    await renderDialog();
    await click(qualityButton("快速生成"));
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    const steps = [...document.querySelectorAll(".variation-workflow-loading li")];
    expect(steps[2]?.textContent).toContain("已选择快速模式");
    expect(steps[2]?.className).toBe("skipped");
    expect($(".variation-workflow-loading strong")?.textContent).toBe("正在生成并校验…");
  });

  it("轮询先看到 awaiting_teacher（POST 还在途）→ 直接进入审阅", async () => {
    installFakeClock();
    h.generate.mockReturnValue(new Promise(() => {}));
    h.fetchByKey.mockResolvedValue(makeRun());
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    expect($(".variation-candidate-list")).not.toBeNull();
  });

  it("409 同键正在生成 → 保留键、继续轮询直到出结果", async () => {
    installFakeClock();
    h.generate.mockRejectedValue(
      new ApiError("idempotency_conflict", 409, "同一批变式题正在生成，请稍候", { runId: "run-1", status: "reviewing" }),
    );
    let ready = false;
    h.fetchByKey.mockImplementation(async () => (ready ? makeRun() : makeRunningRun("reviewing")));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    expect($(".variation-workflow-loading")).not.toBeNull();
    expect(formError()).toBeNull();
    await advance(1500);
    expect(activeStep()).toContain("审校 Agent");

    ready = true;
    await advance(1500);
    expect($(".variation-candidate-list")).not.toBeNull();
    expect(h.generate).toHaveBeenCalledTimes(1);
  });

  it("轮询到 failed（僵尸扫描）→ 显示失败文案，回到表单；重试换新键", async () => {
    installFakeClock();
    h.generate.mockReturnValueOnce(new Promise(() => {}));
    h.fetchByKey.mockResolvedValue(makeRunningRun("failed", { errorCode: "variation_run_interrupted", error: "生成进程意外中断，请重新发起" }));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    expect(formError()).toBe("生成进程意外中断，请重新发起");
    expect($(".variation-form")).not.toBeNull();

    h.fetchByKey.mockResolvedValue(null);
    h.generate.mockReturnValueOnce(new Promise(() => {}));
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    expect(postedBody(1).idempotencyKey).not.toBe(postedBody(0).idempotencyKey);
    expect(postedBody(1).idempotencyKey).toMatch(IDEMPOTENCY_KEY_PATTERN);
  });
});

describe("失败文案按 code", () => {
  it.each([
    [new ApiError("variation_source_ineligible", 409, "无关文案", { reason: "answer_missing" }), "本题暂无答案，无法生成变式。可先通过答案补录补齐"],
    [new ApiError("quota_exceeded", 429, "无关文案", {}), "本月变式额度已用完，请联系管理员"],
    [new ApiError("model_timeout", 504, "无关文案", {}), "模型响应超时，可在模型配置里调大超时后重试"],
    [new ApiError("variation_rejected", 422, "审校评分低于 75 分，整批未通过", { rule: "review_score" }), "审校评分低于 75 分，整批未通过"],
    [new ApiError("idempotency_conflict", 409, "这批候选题已经放弃，请重新发起", { status: "cancelled" }), "这批候选题已经放弃，请重新发起"],
  ])("%s → 对应文案；表单回来，重试换新键", async (error, message) => {
    h.generate.mockRejectedValueOnce(error);
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await settle();

    expect(formError()).toBe(message);
    expect($(".variation-form")).not.toBeNull();

    h.generate.mockReturnValueOnce(new Promise(() => {}));
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    expect(postedBody(1).idempotencyKey).not.toBe(postedBody(0).idempotencyKey);
  });

  it("POST 网络失败 → 继续轮询；30 s 都没看到运行 → 「网络中断，请重试」，重试用同一个键", async () => {
    installFakeClock();
    h.generate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    await advance(15_000);
    expect($(".variation-workflow-loading")).not.toBeNull();
    expect(formError()).toBeNull();

    await advance(16_000);
    expect(formError()).toBe("网络中断，请重试");

    h.generate.mockReturnValueOnce(new Promise(() => {}));
    await click(buttonByText($(".variation-dialog > footer")!, "重试"));
    expect(postedBody(1).idempotencyKey).toBe(postedBody(0).idempotencyKey);
  });

  it("每次轮询都要 8 s（http.ts 的 GET 重试退避）：照样按时间在 30 s 后判定，不拖到 20 次轮询之后", async () => {
    installFakeClock();
    h.generate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    h.fetchByKey.mockImplementation(
      () => new Promise((_resolve, reject) => setTimeout(() => reject(new TypeError("Failed to fetch")), 8_000)),
    );
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    await advance(29_000);
    expect($(".variation-workflow-loading")).not.toBeNull();
    expect(h.fetchByKey.mock.calls.length).toBeLessThanOrEqual(5); // 慢轮询不会叠起来

    await advance(2_000);
    expect(formError()).toBe("网络中断，请重试");
  });

  it("墙钟往回拨（系统改时间）不拖延判定：看门狗用单调时钟", async () => {
    installFakeClock();
    h.generate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    vi.setSystemTime(Date.now() - 10 * 60_000);
    await advance(29_000);
    expect($(".variation-workflow-loading")).not.toBeNull();
    await advance(2_000);
    expect(formError()).toBe("网络中断，请重试");
  });

  it("浏览器离线：轮询照样发（networkMode always），哪怕一次都没回来，30 s 后也判网络中断", async () => {
    installFakeClock();
    onlineManager.setOnline(false);
    h.generate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    h.fetchByKey.mockReturnValue(new Promise(() => {}));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    expect(h.fetchByKey).toHaveBeenCalled();
    await advance(29_000);
    expect($(".variation-workflow-loading")).not.toBeNull();
    await advance(2_000);
    expect(formError()).toBe("网络中断，请重试");
  });

  it("POST 网络失败但运行在服务端照样跑完 → 轮询拿到候选", async () => {
    installFakeClock();
    h.generate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    let polls = 0;
    h.fetchByKey.mockImplementation(async () => {
      polls += 1;
      return polls < 3 ? makeRunningRun("generating") : makeRun();
    });
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);
    await advance(3000);

    expect($(".variation-candidate-list")).not.toBeNull();
  });
});

describe("待重放时锁定参数", () => {
  async function interrupt(): Promise<Record<string, unknown>> {
    h.profiles = { items: [profile("p-1", "通义千问")], defaultProfileId: null };
    h.generate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await renderDialog();
    // Select 的下拉挑选依赖 flushMotion（真实的 setTimeout）：先在真定时器下选好参数，再假表。
    await pickOption("数量", "3 道");
    await pickOption("命题模型", "通义千问");
    await typeInto($('input[name="focus"]'), "改为生活情境");
    installFakeClock();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);
    await advance(31_000);
    expect(formError()).toBe("网络中断，请重试");
    return postedBody(0);
  }

  it("网络中断（保留了键）：表单全部禁用，主按钮只剩「重试」，底注说明为什么", async () => {
    await interrupt();

    const controls = [...document.querySelectorAll<HTMLButtonElement>(".variation-form input, .variation-form textarea, .variation-form button")];
    expect(controls.length).toBeGreaterThan(5);
    expect(controls.every((control) => control.disabled)).toBe(true);
    expect(buttonByText($(".variation-dialog > footer")!, "开始生成")).toBeUndefined();
    expect(buttonByText($(".variation-dialog > footer")!, "重试")?.disabled).toBe(false);
    expect($(".variation-dialog > footer p")?.textContent).toBe(
      "刚才的请求可能已经在服务端生成完毕；在这批结果被取回或确认丢失之前，参数保持锁定——点「重试」按原样重放，点「取消」会先去确认一次这批结果。",
    );
    // 关闭照样可以（会先按键查一次，见下面「关闭前先按键查一次」）。
    expect(buttonByText($(".variation-dialog > footer")!, "取消")?.disabled).toBe(false);
  });

  it("重试：同一个键、同样的参数（服务端重放只认键）", async () => {
    const first = await interrupt();
    h.generate.mockReturnValueOnce(new Promise(() => {}));
    await click(buttonByText($(".variation-dialog > footer")!, "重试"));

    expect(postedBody(1)).toEqual(first);
    expect(first).toMatchObject({ count: 3, generatorProfileId: "p-1", focus: "改为生活情境" });
  });

  it("换了键的失败（如额度用完）不锁：参数照常可改，按钮仍是「开始生成」", async () => {
    h.generate.mockRejectedValueOnce(new ApiError("quota_exceeded", 429, "无关文案", {}));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await settle();

    expect(formError()).toBe("本月变式额度已用完，请联系管理员");
    expect(findSelect("数量").disabled).toBe(false);
    expect($<HTMLInputElement>('input[name="focus"]')?.disabled).toBe(false);
    expect(buttonByText($(".variation-dialog > footer")!, "开始生成")?.disabled).toBe(false);
  });

  describe("关闭前先按键查一次（final-review-D M3）", () => {
    it("按键查到 awaiting_teacher（候选已就绪）→ 直接进入审阅，不关闭、不发新的 POST", async () => {
      const first = await interrupt();
      h.fetchByKey.mockResolvedValueOnce(makeRun());

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      expect(onClose).not.toHaveBeenCalled();
      expect($(".variation-candidate-list")).not.toBeNull();
      expect(h.generate).toHaveBeenCalledTimes(1);
      expect(h.fetchByKey.mock.calls.at(-1)![0]).toBe(first.idempotencyKey);
    });

    it("按键查到仍在生成 → 留在运行中（看门狗接管），不关闭、不发新的 POST", async () => {
      await interrupt();
      h.fetchByKey.mockResolvedValueOnce(makeRunningRun("generating"));

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      expect(onClose).not.toHaveBeenCalled();
      expect($(".variation-workflow-loading")).not.toBeNull();
      expect(h.generate).toHaveBeenCalledTimes(1);
    });

    it("按键查到 failed（这个键已经没有可等的了）→ 按今天的样子关闭", async () => {
      await interrupt();
      h.fetchByKey.mockResolvedValueOnce(makeRunningRun("failed", { errorCode: "variation_run_interrupted" }));

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("查不到（404 → null）→ 按今天的样子关闭", async () => {
      await interrupt();
      h.fetchByKey.mockResolvedValueOnce(null);

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("这次按键查的请求本身失败（网络错误）→ 同样按今天的样子关闭", async () => {
      await interrupt();
      h.fetchByKey.mockRejectedValueOnce(new TypeError("Failed to fetch"));

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("这一次查是有界的：只尝试一次（maxAttempts: 1）、带 abort 信号，不叠加 http.ts 默认的 5 次退避（残留轮）", async () => {
      const first = await interrupt();
      h.fetchByKey.mockResolvedValueOnce(makeRun());

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      const [key, options] = h.fetchByKey.mock.calls.at(-1)! as [string, { signal?: AbortSignal; maxAttempts?: number }];
      expect(key).toBe(first.idempotencyKey);
      expect(options.maxAttempts).toBe(1);
      expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    it("查的这段时间显示「正在确认本批是否已生成…」（可见反馈，不只是按钮变灰），关闭类操作与「重试」都锁住", async () => {
      await interrupt();
      const pending = deferred<VariationRunOut | null>();
      h.fetchByKey.mockReturnValueOnce(pending.promise);

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);

      expect($(".variation-dialog > footer p")?.textContent).toBe("正在确认本批是否已生成…");
      expect(buttonByText($(".variation-dialog > footer")!, "取消")?.disabled).toBe(true);
      expect(buttonByText($(".variation-dialog > footer")!, "重试")?.disabled).toBe(true);
      // 查重放期间也算 busy，Dialog 的右上角关闭按钮不渲染。
      expect($<HTMLButtonElement>('header button[aria-label="关闭"]')).toBeNull();

      await act(async () => {
        pending.resolve(null);
      });
      await advance(0);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it(`半开连接（请求挂起不回来）：约 ${REPLAY_CHECK_TIMEOUT_MS} ms 超时自动 abort，按今天的样子关闭，不会永远锁住`, async () => {
      await interrupt();
      h.fetchByKey.mockImplementationOnce(
        (_key: string, options?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      );

      await click(buttonByText($(".variation-dialog > footer")!, "取消"));
      await advance(0);
      expect($(".variation-dialog > footer p")?.textContent).toBe("正在确认本批是否已生成…");
      expect(onClose).not.toHaveBeenCalled();

      await advance(REPLAY_CHECK_TIMEOUT_MS - 500);
      expect(onClose).not.toHaveBeenCalled();

      await advance(500);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});

describe("对外报告「已发出请求」", () => {
  it("编辑中是 false；一开始生成就是 true，进入审阅后仍是 true", async () => {
    h.generate.mockResolvedValue({ run: makeRun(), cached: false });
    await renderDialog();
    expect(onActiveChange).toHaveBeenLastCalledWith(false);

    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    expect(onActiveChange).toHaveBeenLastCalledWith(true);
    await settle();
    expect($(".variation-candidate-list")).not.toBeNull();
    expect(onActiveChange).toHaveBeenLastCalledWith(true);
  });
});

describe("关闭", () => {
  it("编辑中：取消 / 右上角关闭 / Esc / 点背景都直接关", async () => {
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "取消"));
    await click($('header button[aria-label="关闭"]'));
    await pressEscape();
    await clickScrim();
    expect(onClose).toHaveBeenCalledTimes(4);
    expect(h.discard).not.toHaveBeenCalled();

    // 点对话框内部不算点背景（面板与遮罩是兄弟节点，面板上的点击本来就到不了遮罩的 onClick）。
    await act(async () => {
      $('[role="dialog"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it("运行中：Esc、点背景都不关", async () => {
    installFakeClock();
    h.generate.mockReturnValue(new Promise(() => {}));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await advance(0);

    await pressEscape();
    await clickScrim();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("有候选时关闭 = 放弃本批：发 discard，成功后 onDiscarded", async () => {
    h.generate.mockResolvedValue({ run: makeRun({ runId: "run-9" }), cached: false });
    h.discard.mockResolvedValue(makeRun({ runId: "run-9", status: "cancelled" }));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await settle();

    await pressEscape();
    await settle();

    expect(h.discard).toHaveBeenCalledWith("run-9");
    expect(onDiscarded).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("放弃失败 → 显示错误、不关；运行已被别处处理（variation_run_state_conflict）→ 直接关、不报「已放弃」", async () => {
    h.generate.mockResolvedValue({ run: makeRun(), cached: false });
    h.discard.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await settle();

    await click(buttonByText($(".variation-dialog > footer")!, "放弃本批"));
    await settle();
    expect(formError()).toBe("网络请求失败，请重试");
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    h.discard.mockRejectedValueOnce(new ApiError("variation_run_state_conflict", 409, "这批候选题当前不可放弃", { status: "complete" }));
    await click(buttonByText($(".variation-dialog > footer")!, "放弃本批"));
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDiscarded).not.toHaveBeenCalled();
  });

  it("缓存命中（200 cached）也照样进入审阅", async () => {
    h.generate.mockResolvedValue({ run: makeRun({ cached: true }), cached: true });
    await renderDialog();
    await click(buttonByText($(".variation-dialog > footer")!, "开始生成"));
    await settle();

    expect($(".variation-candidate-list")).not.toBeNull();
  });
});
