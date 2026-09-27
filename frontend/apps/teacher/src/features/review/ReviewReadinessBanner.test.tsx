// @vitest-environment happy-dom
/**
 * `ReviewReadinessBanner` 的就绪提示契约（docs/plan/10 §3.8、docs/rebuild/10 §2.5、验收 41~44）。
 *
 * 钉四件事：
 *
 * 1. **每个非法题号一行**：`questionId` 非空 → 「跳转修正」按钮（点了回调带该 id）；
 *    `questionId` 为 `null` → 纯文本，**没有按钮**。
 * 2. **缺页** → 一行 + 「重新上传补齐」链接，href 带回同一个文档 id（`/?resume=<id>`）。
 * 3. **绝不渲染节内缺号 pill**（`.section-gap-pill`）——缺号挂在 `SectionHeader`，这里从不出现。
 * 4. **`page_content_locked` 单独一块**，写清「这里修不了」，且不给任何跳转按钮。
 *
 * `extra` 用的是 Task 7 冻结的真实形状（`_review_not_ready_error`：三个键恒在）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { ReviewReadinessBanner } from "./ReviewReadinessBanner";
import type { ReviewApiError, ReviewLooseImage } from "./reviewMachine";

const DOC_ID = "doc-1";

/** 缺页 + 两个非法题号（一个能定位、一个不能）——一次覆盖两种行型。 */
const NOT_READY: ReviewApiError = {
  code: "review_not_ready",
  detail: "缺少第 3、7 页，请重新上传补齐",
  extra: {
    failureCode: "missing_pages",
    missingPageNumbers: [3, 7],
    invalidNumbers: [
      { number: "5-1", questionId: "q-5", sectionId: "s-1" },
      { number: "9-2", questionId: null, sectionId: "s-2" },
    ],
  },
};

const LOCKED: ReviewApiError = {
  code: "page_content_locked",
  detail: "第 3 页已有识别结果，不能用不同图片覆盖；请新建试卷重新上传",
  extra: {},
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

async function render(error: ReviewApiError, onJump = vi.fn()) {
  await act(async () => {
    root.render(
      createElement(ReviewReadinessBanner, { error, documentId: DOC_ID, onJumpToQuestion: onJump }),
    );
  });
  return onJump;
}

describe("ReviewReadinessBanner", () => {
  it("缺页一行 + 重新上传补齐链接，href 带同一个文档 id", async () => {
    await render(NOT_READY);

    const row = container.querySelector<HTMLElement>(".readiness-missing-pages")!;
    expect(row.textContent).toContain("缺少第 3、7 页");
    const link = row.querySelector<HTMLAnchorElement>("[data-readiness-resume]")!;
    expect(link.getAttribute("href")).toBe(`/?resume=${DOC_ID}`);
    expect(link.textContent).toContain("重新上传补齐");
  });

  it("每个非法题号一行；有 questionId 的给跳转按钮，为 null 的只有纯文本", async () => {
    const onJump = await render(NOT_READY);

    const rows = container.querySelectorAll<HTMLElement>(".readiness-invalid-number");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute("data-invalid-number")).toBe("5-1");
    expect(rows[1]!.getAttribute("data-invalid-number")).toBe("9-2");

    // 有落点的那行：按钮 + data-question-id
    expect(rows[0]!.getAttribute("data-question-id")).toBe("q-5");
    expect(rows[0]!.textContent).toContain("题号非法（5-1）");

    // 没有落点的那行：不给按钮，只给一句说明
    expect(rows[1]!.getAttribute("data-question-id")).toBe("");
    expect(rows[1]!.querySelector("button")).toBeNull();
    expect(rows[1]!.textContent).toContain("手动找到该题");

    // 全场只有一个跳转按钮（只有非 null 的那条才画）
    const jumps = container.querySelectorAll("[data-readiness-jump]");
    expect(jumps).toHaveLength(1);

    await act(async () => {
      (jumps[0] as HTMLButtonElement).click();
    });
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith("q-5");
  });

  it("绝不渲染节内缺号 pill（缺号挂在 SectionHeader，不在横幅）", async () => {
    await render(NOT_READY);
    expect(container.querySelector(".section-gap-pill")).toBeNull();
    expect(container.querySelector(".readiness-gap")).toBeNull();
    expect(container.textContent).not.toContain("缺第");
  });

  it("page_content_locked 是单独一块，写清这里修不了，且不给跳转按钮", async () => {
    await render(LOCKED);

    const banner = container.querySelector<HTMLElement>(".review-readiness-banner.locked")!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain("第 3 页已有识别结果");
    expect(banner.textContent).toContain("修不了");
    expect(banner.textContent).toContain("新建试卷重新上传");
    expect(container.querySelector("[data-readiness-jump]")).toBeNull();
    expect(container.querySelector("[data-readiness-resume]")).toBeNull();
  });

  it("没有可点落点时（编号为空）退回服务端的 detail 文案", async () => {
    await render({
      code: "review_not_ready",
      detail: "原卷没有可入库的题目，请先完成识别",
      extra: { failureCode: "no_questions", missingPageNumbers: [], invalidNumbers: [] },
    });

    expect(container.querySelector(".readiness-rows")).toBeNull();
    expect(container.textContent).toContain("原卷没有可入库的题目");
  });
});

// ---------------------------------------------------------------------------
// docs/rebuild/10e §四.2：入库被 `pending_images` 挡住
// ---------------------------------------------------------------------------

const PENDING_IMAGES: ReviewApiError = {
  code: "review_not_ready",
  detail: "还有 3 张图片没有绑定（第 12、13、14 页），请绑定或忽略后重试",
  extra: {
    failureCode: "pending_images",
    missingPageNumbers: [],
    invalidNumbers: [],
    pendingImageIds: ["li-12", "li-13", "li-unknown"],
  },
};

function looseImage(id: string, pageNumber: number, status: ReviewLooseImage["status"] = "pending"): ReviewLooseImage {
  return {
    id,
    pageNumber,
    bbox: { x: 10, y: 40, width: 60, height: 8 },
    status,
    reason: "after_answer",
    candidates: [],
    boundQuestionId: null,
    boundMaterialId: null,
    boundAssetId: null,
  };
}

describe("ReviewReadinessBanner · 10e pending_images", () => {
  it("每张待绑定图片一行（页码取本地），「定位绑定」回调带图片 id；本地已处理的标「已处理」、不给按钮", async () => {
    const onJumpToLooseImage = vi.fn();
    await act(async () => {
      root.render(
        createElement(ReviewReadinessBanner, {
          error: PENDING_IMAGES,
          documentId: DOC_ID,
          onJumpToQuestion: vi.fn(),
          looseImages: { "li-12": looseImage("li-12", 12), "li-13": looseImage("li-13", 13, "ignored") },
          onJumpToLooseImage,
        }),
      );
    });
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".readiness-pending-image"));
    expect(rows.map((row) => row.dataset.pendingImage)).toEqual(["li-12", "li-13", "li-unknown"]);
    expect(rows[0]!.textContent).toContain("第 12 页 · 待绑定图片");
    expect(rows[1]!.textContent).toContain("已处理");
    expect(rows[1]!.querySelector("button")).toBeNull();
    expect(rows[2]!.textContent).toContain("一张待绑定图片");
    expect(rows[2]!.querySelector("button")).toBeNull();

    await act(async () => {
      rows[0]!.querySelector<HTMLButtonElement>("[data-readiness-loose-jump]")!.click();
    });
    expect(onJumpToLooseImage).toHaveBeenCalledWith("li-12");
    // 不是一句通用错误：有可操作的行时不回退到 detail。
    expect(container.querySelector(".readiness-detail")).toBeNull();
  });

  it("`pendingImageIds` 恒在但为空（别的档位）→ 不画图片行", async () => {
    await act(async () => {
      root.render(
        createElement(ReviewReadinessBanner, {
          error: { ...NOT_READY, extra: { ...NOT_READY.extra, pendingImageIds: [] } },
          documentId: DOC_ID,
          onJumpToQuestion: vi.fn(),
        }),
      );
    });
    expect(container.querySelector(".readiness-pending-image")).toBeNull();
    expect(container.querySelector(".readiness-missing-pages")).not.toBeNull();
  });
});
