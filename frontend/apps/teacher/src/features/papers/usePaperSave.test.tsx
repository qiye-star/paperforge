// @vitest-environment happy-dom
/**
 * `usePaperSave` 的 DOM 契约（docs/rebuild/12 Task 11）：真 `QueryClient` + 全局打桩的 `fetch`
 * （照 `BankPage.test.tsx`/`useUploadOrchestration.react.test.tsx` 的 Approach B 惯例），断言
 * 请求形状（新卷 POST /papers、已有卷 PUT /papers/{id}）与 `status` 的四个状态转移
 * （dirty → saving → saved / error）。
 *
 * 不用 pure-extraction（把 `save()` 拆成不依赖 React 的纯函数）——`useCreatePaper`/`useSavePaper`
 * 本身就是 `useMutation` 的薄封装，这层唯一的价值就是"分支到哪个 mutation + 更新 ref"，拆出来
 * 测反而要自己重新搭一遍 QueryClient 上下文，不如直接挂载真 hook 验证行为。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";

import { createQueryClient, type Paper } from "@jianti/api-client";
import type { QueryClient } from "@tanstack/react-query";

import { createMount, flush, type Mounted } from "../settings/shared/domTestUtils";
import { paperFingerprint, type PaperDraft } from "./paperReducer";
import { usePaperSave, type PaperSaveController } from "./usePaperSave";

// ---- fetch 打桩（按 method + pathname，最简版，本文件只需要两条路由） ----------

interface FetchCall {
  method: string;
  url: URL;
  body: unknown;
}

let calls: FetchCall[] = [];
let pending: { resolve: (response: Response) => void; reject: (error: unknown) => void } | null = null;
let mode: "auto" | "manual" = "auto";
let autoReply: (call: FetchCall) => Response = () => jsonResponse(PAPER);

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function installFetch(): void {
  calls = [];
  pending = null;
  mode = "auto";
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const call: FetchCall = { method, url, body };
    calls.push(call);
    if (mode === "manual") {
      return new Promise<Response>((resolve, reject) => {
        pending = { resolve, reject };
      });
    }
    return Promise.resolve(autoReply(call));
  });
}

// ---- 夹具 -------------------------------------------------------------------

const SETTINGS: PaperDraft["settings"] = {
  version: 1,
  presetKey: "classroom_quiz",
  presetVersion: 1,
  subject: "数学",
  stage: "middle",
  columns: 1,
  showCandidateInfo: true,
  notice: "",
  sections: [{ id: "objective", title: "客观题", acceptedTypes: ["single"], defaultScore: 5, scoreSequence: [] }],
};

const PAPER: Paper = {
  id: "p-1",
  folderId: null,
  title: "期中练习",
  subtitle: "",
  settings: SETTINGS,
  items: [],
  totalScore: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function newDraft(over: Partial<PaperDraft> = {}): PaperDraft {
  return {
    paperId: null,
    folderId: null,
    title: "期中练习",
    subtitle: "",
    settings: SETTINGS,
    items: [],
    questions: {},
    selectedQuestionId: null,
    ...over,
  };
}

// ---- 挂载 -------------------------------------------------------------------

const latest: { value: PaperSaveController | null } = { value: null };

function Harness({ draft }: { draft: PaperDraft }) {
  latest.value = usePaperSave(draft);
  return null;
}

let mounted: Mounted;
let currentQueryClient: QueryClient | undefined;

async function mount(draft: PaperDraft): Promise<void> {
  currentQueryClient = createQueryClient();
  mounted = createMount();
  await mounted.render(
    createElement(QueryClientProvider, { client: currentQueryClient }, createElement(Harness, { draft })),
  );
}

/** 复用同一个 QueryClient/root 重新渲染——模拟"草稿变了，组件重渲染"，不是重新挂载。 */
async function rerender(draft: PaperDraft): Promise<void> {
  await mounted.render(
    createElement(QueryClientProvider, { client: currentQueryClient! }, createElement(Harness, { draft })),
  );
}

beforeEach(() => {
  installFetch();
  latest.value = null;
});

afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("新卷（paperId 为空）", () => {
  it("save() 调 POST /papers，body 是 toWriteBody(draft) + folderId，成功后返回 PaperOut 并转 saved", async () => {
    autoReply = () => jsonResponse(PAPER, 201);
    const draft = newDraft({ folderId: "f-1", items: [] });
    await mount(draft);

    expect(latest.value!.status).toBe("idle"); // 新卷无题

    let result: Paper | undefined;
    await act(async () => {
      result = await latest.value!.save();
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe("/api/papers");
    expect(calls[0]!.body).toEqual({
      title: "期中练习",
      subtitle: "",
      settings: SETTINGS,
      items: [],
      folderId: "f-1",
    });
    expect(result).toEqual(PAPER);
    expect(latest.value!.status).toBe("saved");
  });
});

describe("已有卷（paperId 非空）", () => {
  it("save() 调 PUT /papers/{id}，body 不含 folderId", async () => {
    autoReply = () => jsonResponse(PAPER);
    const draft = newDraft({ paperId: "p-1", folderId: "f-1" });
    await mount(draft);

    await act(async () => {
      await latest.value!.save();
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url.pathname).toBe("/api/papers/p-1");
    expect(calls[0]!.body).toEqual({ title: "期中练习", subtitle: "", settings: SETTINGS, items: [] });
    expect(Object.prototype.hasOwnProperty.call(calls[0]!.body as object, "folderId")).toBe(false);
  });
});

describe("状态转移", () => {
  it("请求在途时 status 为 saving，resolve 后转 saved", async () => {
    mode = "manual";
    const draft = newDraft();
    await mount(draft);

    let savePromise!: Promise<Paper>;
    await act(async () => {
      savePromise = latest.value!.save();
    });
    await flush();
    expect(latest.value!.status).toBe("saving");
    expect(latest.value!.saving).toBe(true);

    await act(async () => {
      pending!.resolve(jsonResponse(PAPER, 201));
      await savePromise;
    });
    await flush();
    expect(latest.value!.status).toBe("saved");
    expect(latest.value!.saving).toBe(false);
  });

  it("失败时 status 为 error，save() 原样抛出", async () => {
    mode = "manual";
    const draft = newDraft();
    await mount(draft);

    let savePromise!: Promise<Paper>;
    let caught: unknown;
    await act(async () => {
      savePromise = latest.value!.save().catch((error: unknown) => {
        caught = error;
        throw error;
      });
    });

    await act(async () => {
      pending!.resolve(jsonResponse({ type: "about:blank", title: "err", status: 500, code: "internal_error", detail: "坏了", extra: {}, retryable: false }, 500));
      await savePromise.catch(() => {});
    });

    expect(caught).toBeDefined();
    expect(latest.value!.status).toBe("error");
  });
});

describe("markSaved（fix round 1 Important：打开已保存的卷不该先闪一下「未保存」）", () => {
  it("设为已保存基线后 status 为 saved；之后编辑转 dirty", async () => {
    // 模拟 `hydrate` 打开一份已有题目的已保存试卷：这时候 `savedFingerprint` 还是初始的 null，
    // 光靠 `deriveSaveStatus` 会先判成 dirty——Task 12 的 PaperBuilderPage 需要在 hydrate 之后
    // 立刻调 `markSaved(paperFingerprint(hydratedState))`，把这份"服务端已保存的版本"设为基线。
    const draft = newDraft({ paperId: "p-1", items: [{ questionId: "q1", sectionId: "objective", score: 5 }] });
    await mount(draft);
    expect(latest.value!.status).toBe("dirty");

    const baseline = paperFingerprint(draft);
    await act(async () => {
      latest.value!.markSaved(baseline);
    });
    expect(latest.value!.status).toBe("saved");

    const edited: PaperDraft = { ...draft, title: "改过的标题" };
    await rerender(edited);
    expect(latest.value!.status).toBe("dirty");

    // 改回原值：指纹与基线重新相等，回到 saved（同 paperReducer 侧的语义）。
    await rerender(draft);
    expect(latest.value!.status).toBe("saved");
  });
});
