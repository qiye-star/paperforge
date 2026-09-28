// @vitest-environment happy-dom
/**
 * `FolderTree`：层级缩进与计数、选中高亮、快速入口、增删改移四个回调、「移动到…」目标过滤、
 * 智能目录点选与 `null` 分面值（Task 13 brief §测试）。
 *
 * 09c：新建 / 重命名 / 删除从 window.prompt / confirm 换成应用内对话框（submitPrompt / confirmIn / cancelIn）；
 * 智能目录只剩「按地区」「按教材」，默认都收起，点标题按钮展开（原生 details 换成 Collapse）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";

import type { components } from "@jianti/api-client";

import { cancelIn, createUiMount, dialogByTitle, flushMotion, queryDialog, submitPrompt, type UiMounted } from "@jianti/ui/test-utils";

import { buttonByText, click } from "../settings/shared/domTestUtils";
import { UNFILED, UNSET } from "./bankFilters";
import { FolderTree, validMoveTargets, type BankFacets, type FolderTreeProps } from "./FolderTree";

type WireFolder = components["schemas"]["QuestionFolderOut"];
type WireProfile = components["schemas"]["BankProfileOut"];

let mounted: UiMounted;

beforeEach(() => {
  mounted = createUiMount();
});

afterEach(async () => {
  await mounted.unmount();
  vi.restoreAllMocks();
});

function folder(over: Partial<WireFolder> & Pick<WireFolder, "id" | "name">): WireFolder {
  return { parentId: null, questionCount: 0, ...over };
}

function profile(over: Partial<WireProfile> = {}): WireProfile {
  return { region: "全国", textbook: "人教版", grades: [], ...over };
}

function facets(over: Partial<BankFacets> = {}): BankFacets {
  return { grades: [], regions: [], textbooks: [], ...over };
}

function baseProps(over: Partial<FolderTreeProps> = {}): FolderTreeProps {
  return {
    folders: [],
    facets: facets(),
    approvedTotal: 0,
    activeFolderId: null,
    activeSmart: null,
    profile: profile(),
    onSelectFolder: vi.fn(),
    onSelectSmart: vi.fn(),
    onCreate: vi.fn(),
    onRename: vi.fn(),
    onMove: vi.fn(),
    onDelete: vi.fn(),
    onEditProfile: vi.fn(),
    ...over,
  };
}

async function render(over: Partial<FolderTreeProps> = {}) {
  const props = baseProps(over);
  await mounted.render(createElement(FolderTree, props));
  return props;
}

describe("快速入口", () => {
  it("全部题目显示 approvedTotal，未分类不带计数", async () => {
    await render({ approvedTotal: 42 });
    const all = buttonByText(mounted.container, "全部题目");
    expect(all?.textContent).toContain("42");
    const unfiled = buttonByText(mounted.container, "未分类");
    expect(unfiled).toBeDefined();
  });

  it("activeFolderId=null 且 activeSmart=null 时「全部题目」高亮", async () => {
    await render({ activeFolderId: null, activeSmart: null });
    expect(buttonByText(mounted.container, "全部题目")?.className).toContain("active");
  });

  it("activeFolderId=unfiled 时「未分类」高亮，点击回调 onSelectFolder(UNFILED)", async () => {
    const props = await render({ activeFolderId: UNFILED });
    expect(buttonByText(mounted.container, "未分类")?.className).toContain("active");
    await click(buttonByText(mounted.container, "全部题目"));
    expect(props.onSelectFolder).toHaveBeenCalledWith(null);
  });

  it("点击未分类调用 onSelectFolder(UNFILED)", async () => {
    const props = await render();
    await click(buttonByText(mounted.container, "未分类"));
    expect(props.onSelectFolder).toHaveBeenCalledWith(UNFILED);
  });
});

describe("树渲染层级与计数、选中高亮", () => {
  const folders: WireFolder[] = [
    folder({ id: "a", name: "期中卷", questionCount: 5 }),
    folder({ id: "a1", name: "选择题", parentId: "a", questionCount: 3 }),
    folder({ id: "b", name: "期末卷", questionCount: 2 }),
  ];

  it("子文件夹缩进 8 + depth*14px，行尾显示题数", async () => {
    await render({ folders });
    const rowA = mounted.container.querySelector('[title="期中卷"]')?.closest(".bank-folder-row") as HTMLElement;
    const rowA1 = mounted.container.querySelector('[title="选择题"]')?.closest(".bank-folder-row") as HTMLElement;
    expect(rowA.style.paddingLeft).toBe("8px");
    expect(rowA1.style.paddingLeft).toBe("22px");
    expect(rowA.textContent).toContain("5");
    expect(rowA1.textContent).toContain("3");
  });

  it("activeFolderId 命中的文件夹行加 active，点击调用 onSelectFolder(id)", async () => {
    const props = await render({ folders, activeFolderId: "a1" });
    const rowA1 = mounted.container.querySelector('[title="选择题"]')?.closest(".bank-folder-row");
    expect(rowA1?.className).toContain("active");
    const rowA = mounted.container.querySelector('[title="期中卷"]')?.closest(".bank-folder-row");
    expect(rowA?.className).not.toContain("active");

    await click(mounted.container.querySelector('[title="期中卷"]'));
    expect(props.onSelectFolder).toHaveBeenCalledWith("a");
  });

  it("没有文件夹时显示空态提示", async () => {
    await render({ folders: [] });
    expect(mounted.container.textContent).toContain("新建文件夹，把常用题目按备课习惯归档。");
  });
});

function newFolderButton(): Element | null {
  return mounted.container.querySelector('.folder-pane-heading button[title="新建文件夹"]');
}

describe("新建 / 重命名 / 删除", () => {
  it("「我的文件夹」标题行的 ＋ 始终可点：没有文件夹、没有选择时也能新建（原 BulkActions「新建文件夹始终可点」）", async () => {
    const props = await render({ folders: [] });
    const plus = newFolderButton() as HTMLButtonElement;
    expect(plus.disabled).toBe(false);
    expect(plus.closest(".folder-pane-heading")?.textContent).toContain("我的文件夹");
    await click(plus);
    await submitPrompt("新建文件夹名称", "备课");
    expect(props.onCreate).toHaveBeenCalledOnce();
    expect(props.onCreate).toHaveBeenCalledWith(null, "备课");
  });

  it("顶部「新建文件夹」在根位置调用 onCreate(null, 名称)", async () => {
    const props = await render({ activeFolderId: null });
    await click(newFolderButton());
    await submitPrompt("新建文件夹名称", "新文件夹");
    expect(props.onCreate).toHaveBeenCalledWith(null, "新文件夹");
  });

  it("在自建文件夹内新建时调用 onCreate(当前文件夹, 名称)", async () => {
    const folders = [folder({ id: "a", name: "期中卷" })];
    const props = await render({ folders, activeFolderId: "a" });
    await click(newFolderButton());
    await submitPrompt("新建文件夹名称", "子文件夹");
    expect(props.onCreate).toHaveBeenCalledWith("a", "子文件夹");
  });

  it("在未分类里新建仍然落到根（未分类不是真实文件夹）", async () => {
    const props = await render({ activeFolderId: UNFILED });
    await click(newFolderButton());
    await submitPrompt("新建文件夹名称", "新文件夹");
    expect(props.onCreate).toHaveBeenCalledWith(null, "新文件夹");
  });

  it("输入空白（确认键禁用）/ 取消时不调用 onCreate", async () => {
    const props = await render();
    await click(newFolderButton());
    await submitPrompt("新建文件夹名称", "   ");
    expect(props.onCreate).not.toHaveBeenCalled();
    expect((dialogByTitle("新建文件夹名称").querySelector("[data-dialog-confirm]") as HTMLButtonElement).disabled).toBe(true);
    await cancelIn("新建文件夹名称");
    expect(queryDialog("新建文件夹名称")).toBeNull();

    await click(newFolderButton());
    await cancelIn("新建文件夹名称");
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it("新建子文件夹按钮总是把该行文件夹 id 当 parentId，不看 activeFolderId", async () => {
    const folders = [folder({ id: "a", name: "期中卷" }), folder({ id: "b", name: "期末卷" })];
    const props = await render({ folders, activeFolderId: "b" });
    await click(mounted.container.querySelector('button[title="新建子文件夹"]'));
    await submitPrompt("新建文件夹名称", "子级");
    expect(props.onCreate).toHaveBeenCalledWith("a", "子级");
  });

  it("重命名：对话框预填旧名，提交新名调用 onRename", async () => {
    const folders = [folder({ id: "a", name: "旧名字" })];
    const props = await render({ folders });
    await click(mounted.container.querySelector('button[title="重命名"]'));
    const input = dialogByTitle("重命名文件夹").querySelector("[data-dialog-input]") as HTMLInputElement;
    expect(input.value).toBe("旧名字");
    await submitPrompt("重命名文件夹", "新名字");
    expect(props.onRename).toHaveBeenCalledWith("a", "新名字");
  });

  it("重命名：名称去空白后与原名相同时不调用 onRename", async () => {
    const folders = [folder({ id: "a", name: "旧名字" })];
    const props = await render({ folders });
    await click(mounted.container.querySelector('button[title="重命名"]'));
    await submitPrompt("重命名文件夹", "  旧名字  ");
    expect(props.onRename).not.toHaveBeenCalled();
  });

  it("删除：确认框标题精确匹配，确认后调用 onDelete", async () => {
    const folders = [folder({ id: "a", name: "期中卷" })];
    const props = await render({ folders });
    await click(mounted.container.querySelector('button[title="删除空文件夹"]'));
    const dialog = dialogByTitle("删除空文件夹“期中卷”？");
    await click(dialog.querySelector("[data-dialog-confirm]"));
    await flushMotion();
    expect(props.onDelete).toHaveBeenCalledWith("a");
  });

  it("删除：取消确认时不调用 onDelete", async () => {
    const folders = [folder({ id: "a", name: "期中卷" })];
    const props = await render({ folders });
    await click(mounted.container.querySelector('button[title="删除空文件夹"]'));
    await cancelIn("删除空文件夹“期中卷”？");
    expect(props.onDelete).not.toHaveBeenCalled();
  });
});

describe("移动到…", () => {
  const folders: WireFolder[] = [
    folder({ id: "a", name: "期中卷" }),
    folder({ id: "a1", name: "选择题", parentId: "a" }),
    folder({ id: "b", name: "期末卷" }),
  ];

  it("弹层列出的目标不含自身与子孙，选中调用 onMove", async () => {
    const props = await render({ folders });
    await click(mounted.container.querySelector('button[title="移动到…"]')); // 打开文件夹 a 的弹层（第一个出现的行）
    const menu = mounted.container.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const labels = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) => item.textContent);
    expect(labels).not.toContain("期中卷"); // 不含自身
    expect(labels.some((label) => label?.includes("选择题"))).toBe(false); // 不含子孙
    expect(labels.some((label) => label?.includes("期末卷"))).toBe(true); // 含无关兄弟
    expect(labels).toContain("根目录（顶层）");

    const targetButton = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].find((item) =>
      item.textContent?.includes("期末卷"),
    );
    await click(targetButton);
    expect(props.onMove).toHaveBeenCalledWith("a", "b");
  });

  it("再次点击「移动到…」关闭弹层", async () => {
    await render({ folders: [folder({ id: "a", name: "期中卷" })] });
    const moveButton = mounted.container.querySelector('button[title="移动到…"]');
    await click(moveButton);
    expect(mounted.container.querySelector('[role="menu"]')).not.toBeNull();
    await click(moveButton);
    expect(mounted.container.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("validMoveTargets（纯函数）", () => {
  it("排除自身与全部子孙", () => {
    const folders: WireFolder[] = [
      folder({ id: "a", name: "A" }),
      folder({ id: "a1", name: "A1", parentId: "a" }),
      folder({ id: "a1a", name: "A1a", parentId: "a1" }),
      folder({ id: "b", name: "B" }),
    ];
    const targets = validMoveTargets(folders, "a");
    const ids = targets.map((target) => target.id);
    expect(ids).not.toContain("a");
    expect(ids).not.toContain("a1");
    expect(ids).not.toContain("a1a");
    expect(ids).toContain("b");
    expect(ids).toContain(null);
  });

  it("目标层级 + 子树高度 > 8 时排除该目标", () => {
    // 造一条 7 层深的链：l1 → l2 → … → l7（level 分别 1..7）。
    const chain: WireFolder[] = [];
    let parentId: string | null = null;
    for (let level = 1; level <= 7; level += 1) {
      const id = `l${level}`;
      chain.push(folder({ id, name: `L${level}`, parentId }));
      parentId = id;
    }
    // 待移动的文件夹 subject 自身有一层子文件夹（子树高度 2）。
    const subject = folder({ id: "subject", name: "Subject" });
    const subjectChild = folder({ id: "subject-child", name: "SubjectChild", parentId: "subject" });
    const folders = [...chain, subject, subjectChild];

    const targets = validMoveTargets(folders, "subject");
    const ids = targets.map((target) => target.id);
    // l7 层级=7，子树高度=2 → 7+2=9 > 8，应被排除；l6 层级=6 → 6+2=8，应保留。
    expect(ids).not.toContain("l7");
    expect(ids).toContain("l6");
  });

  it("根目录本身作为目标：子树高度超限时也排除", () => {
    // s1 自身已经是 9 层深的子树（高度 9，超过上限 8），移到根也不合法；
    // 这条链上其余节点全是 s1 的子孙，因此合法目标列表应该整个为空。
    let parentId: string | null = null;
    const chain: WireFolder[] = [];
    for (let level = 1; level <= 9; level += 1) {
      const id = `s${level}`;
      chain.push(folder({ id, name: `S${level}`, parentId }));
      parentId = id;
    }
    const targets = validMoveTargets(chain, "s1");
    expect(targets).toEqual([]);
  });

  it("父子互相指向对方（环）时不会栈溢出——subtreeHeight 与 folderLevels 同款环保护", () => {
    // 畸形数据：a 的 parentId 是 b、b 的 parentId 又是 a。没有环保护时 subtreeHeight 会在
    // a → b → a → b → … 之间无限递归，最终 RangeError: Maximum call stack size exceeded，
    // 直接打断整棵渲染树（Task 13 复审 Important 发现）。
    const folders: WireFolder[] = [
      folder({ id: "a", name: "A", parentId: "b" }),
      folder({ id: "b", name: "B", parentId: "a" }),
    ];
    expect(() => validMoveTargets(folders, "a")).not.toThrow();
    // 环上的两个节点都在「自身与子孙」的排除集合里，只剩根目录这一个合法目标。
    expect(validMoveTargets(folders, "a")).toEqual([{ id: null, label: "根目录（顶层）" }]);
  });
});

function smartToggle(label: string): HTMLButtonElement {
  return [...mounted.container.querySelectorAll<HTMLButtonElement>(".smart-folder-section button[aria-expanded]")].find(
    (button) => button.textContent?.includes(label),
  )!;
}

describe("智能目录", () => {
  it("只有「按地区」「按教材」两段（年级挪进筛选条），默认都收起", async () => {
    await render({ facets: facets({ grades: [{ value: "七年级", count: 5 }] }) });
    const sections = mounted.container.querySelectorAll(".smart-folder-section");
    expect(sections).toHaveLength(2);
    expect(smartToggle("按地区").getAttribute("aria-expanded")).toBe("false");
    expect(smartToggle("按教材").getAttribute("aria-expanded")).toBe("false");
    expect(mounted.container.textContent).not.toContain("按年级");
    expect(mounted.container.textContent).not.toContain("七年级");
  });

  it("点开「按地区」后点选具体地区调用 onSelectSmart(\"region\", value)，命中 activeSmart 时高亮", async () => {
    const props = await render({ facets: facets({ regions: [{ value: "浙江", count: 5 }] }) });
    await click(smartToggle("按地区"));
    expect(smartToggle("按地区").getAttribute("aria-expanded")).toBe("true");
    const button = buttonByText(mounted.container, "浙江");
    expect(button?.className).not.toContain("active");
    await click(button);
    expect(props.onSelectSmart).toHaveBeenCalledWith("region", "浙江");

    // 页面把 activeSmart 换成它之后高亮（段落保持展开）
    await mounted.render(
      createElement(FolderTree, { ...props, activeSmart: { dimension: "region", value: "浙江" } }),
    );
    expect(smartToggle("按地区").getAttribute("aria-expanded")).toBe("true");
    expect(buttonByText(mounted.container, "浙江")?.className).toContain("active");
  });

  it("深链到某个智能目录项（activeSmart）时那一段一开始就展开，另一段仍收起", async () => {
    await render({
      facets: facets({ regions: [{ value: "浙江", count: 5 }], textbooks: [{ value: "人教版", count: 2 }] }),
      activeSmart: { dimension: "textbook", value: "人教版" },
    });
    expect(smartToggle("按教材").getAttribute("aria-expanded")).toBe("true");
    expect(smartToggle("按地区").getAttribute("aria-expanded")).toBe("false");
    expect(buttonByText(mounted.container, "人教版")?.getAttribute("aria-current")).toBe("true");
  });

  it("value 为 null 的分面显示「未设置地区/教材」，点击回调 UNSET", async () => {
    const props = await render({
      facets: facets({
        grades: [{ value: null, count: 1 }],
        regions: [{ value: null, count: 2 }],
        textbooks: [{ value: null, count: 3 }],
      }),
    });
    expect(mounted.container.textContent).not.toContain("未设置地区");
    // 点标题按钮展开两段
    await click(smartToggle("按地区"));
    await click(smartToggle("按教材"));
    expect(mounted.container.textContent).toContain("未设置地区");
    expect(mounted.container.textContent).toContain("未设置教材");
    expect(mounted.container.textContent).not.toContain("未设置年级");

    await click(buttonByText(mounted.container, "未设置地区"));
    expect(props.onSelectSmart).toHaveBeenCalledWith("region", UNSET);
    await click(buttonByText(mounted.container, "未设置教材"));
    expect(props.onSelectSmart).toHaveBeenCalledWith("textbook", UNSET);
  });
});

describe("教学画像摘要", () => {
  it("展示地区、教材与年级，点击调用 onEditProfile", async () => {
    const props = await render({ profile: profile({ region: "浙江", textbook: "人教A版", grades: ["高一", "高二"] }) });
    const button = mounted.container.querySelector(".teacher-profile-summary");
    expect(button?.textContent).toContain("浙江");
    expect(button?.textContent).toContain("人教A版");
    expect(button?.textContent).toContain("高一、高二");
    await click(button);
    expect(props.onEditProfile).toHaveBeenCalledOnce();
  });

  it("没有年级时不显示多余的分隔符", async () => {
    await render({ profile: profile({ region: "浙江", textbook: "人教A版", grades: [] }) });
    const summary = mounted.container.querySelector(".teacher-profile-summary small");
    expect(summary?.textContent).toBe("浙江 · 人教A版");
  });
});
