/**
 * 题库左栏：快速入口（全部题目/未分类）+ 自建文件夹树（增删改移）+ 智能目录（年级/地区/教材）+
 * 教学画像摘要（docs/rebuild/11 §1.2、Task 13 brief）。
 *
 * 纯展示 + 回调，不取数、不持有查询状态——所有数据与写操作都由页面（12 阶段的 `BankPage`）注入，
 * 这样 12 阶段可以直接复用整份组件。DOM 结构与 class 名照抄旧 `components/QuestionBank.tsx` 的
 * `bank-folder-pane`/`bank-folder-row`/`smart-folder-section` 等分区（对应样式已在 09 阶段整段
 * 移植进 `packages/ui/src/styles/globals.css`），教学画像这里只渲染摘要卡片，点击后交给页面弹出
 * `TeacherProfileDialog`（旧版是内联展开表单，新版拆成弹窗，由 `onEditProfile` 桥接）。
 *
 * 新建/重命名沿用 `window.prompt`、删除沿用 `window.confirm`（旧交互，文案原样保留，包括
 * 全角引号）；这三者提交的名称都**不**做 trim（服务端自己 trim + 折叠连续空白），只在本地判断
 * 是否要跳过一次空提交/无变化的重命名。
 *
 * 「移动到…」的合法目标在前端预先过滤（排除自身与子孙、目标层级 + 子树高度 > 8 的目标），
 * 与后端 `folder_depth_exceeded` 同一条规则、服务端仍会兜底校验一遍。
 */
import { useState, type ReactNode } from "react";
import {
  ChevronRight,
  FolderOpen,
  Folder,
  FolderPlus,
  GraduationCap,
  House,
  MapPin,
  Move,
  Pencil,
  UserRound,
  Tags,
  Trash2,
  type LucideIcon,
} from "lucide-react";

import type { components } from "@jianti/api-client";

import { UNFILED, UNSET, type SmartDimension } from "./bankFilters";

type QuestionFolderOut = components["schemas"]["QuestionFolderOut"];
type BankProfileOut = components["schemas"]["BankProfileOut"];

/** 单个分面取值的计数。`value === null` 是「未设置」桶（10f 之后 `FacetCountOut.value` 会变成
 * `string | null`；这里提前按更宽的类型声明，今天服务端仍然只给字符串,赋值天然兼容）。 */
export interface FacetCount {
  value: string | null;
  count: number;
}

export interface BankFacets {
  grades: FacetCount[];
  regions: FacetCount[];
  textbooks: FacetCount[];
}

export interface ActiveSmart {
  dimension: SmartDimension;
  value: string;
}

export interface FolderTreeProps {
  folders: QuestionFolderOut[];
  facets: BankFacets;
  /** 「全部题目」quick link 右侧的计数——题库当前教学范围内的已入库题数。 */
  approvedTotal: number;
  /** `null` = 全部题目；哨兵值 `UNFILED`（"unfiled"）= 未分类；否则是文件夹 id。 */
  activeFolderId: string | null;
  activeSmart: ActiveSmart | null;
  profile: BankProfileOut;
  onSelectFolder: (folderId: string | null) => void;
  onSelectSmart: (dimension: SmartDimension, value: string) => void;
  onCreate: (parentId: string | null, name: string) => void;
  onRename: (id: string, name: string) => void;
  onMove: (id: string, parentId: string | null) => void;
  onDelete: (id: string) => void;
  onEditProfile: () => void;
}

export const MAX_FOLDER_DEPTH = 8;

function folderChildren(folders: QuestionFolderOut[]): Map<string, QuestionFolderOut[]> {
  const children = new Map<string, QuestionFolderOut[]>();
  for (const folder of folders) {
    if (folder.parentId === null) continue;
    const list = children.get(folder.parentId) ?? [];
    list.push(folder);
    children.set(folder.parentId, list);
  }
  return children;
}

function folderById(folders: QuestionFolderOut[]): Map<string, QuestionFolderOut> {
  return new Map(folders.map((folder) => [folder.id, folder]));
}

/** 从根到自身的完整路径，给「移动到…」弹层里的每个候选目标标个位置。 */
function folderPath(folders: QuestionFolderOut[], folderId: string): string {
  const byId = folderById(folders);
  const trail: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(folderId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    trail.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return trail.join(" / ");
}

/** 每个文件夹的层级，根级文件夹记 1 层——与后端「最多 8 层」的计数口径一致。 */
function folderLevels(folders: QuestionFolderOut[]): Map<string, number> {
  const byId = folderById(folders);
  const memo = new Map<string, number>();

  function levelOf(id: string, seen: Set<string>): number {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (seen.has(id)) return 1; // 数据不应出现环，兜底避免递归爆栈
    seen.add(id);
    const folder = byId.get(id);
    const level = folder?.parentId ? levelOf(folder.parentId, seen) + 1 : 1;
    memo.set(id, level);
    return level;
  }

  const result = new Map<string, number>();
  for (const folder of folders) result.set(folder.id, levelOf(folder.id, new Set()));
  return result;
}

/** 子树高度：自身记 1，往下每多一层 +1。与 `folderLevels` 同样的环保护：正常数据里每个 id
 * 在 `children` map 里只会作为唯一父节点的孩子出现一次，`seen` 命中就说明出现了环，
 * 停止继续下探（不抛异常），避免递归爆栈拖垮整棵渲染树。 */
function subtreeHeight(children: Map<string, QuestionFolderOut[]>, folderId: string, seen: Set<string> = new Set()): number {
  if (seen.has(folderId)) return 1; // 数据不应出现环，兜底避免递归爆栈
  seen.add(folderId);
  const kids = children.get(folderId) ?? [];
  if (kids.length === 0) return 1;
  return 1 + Math.max(...kids.map((kid) => subtreeHeight(children, kid.id, seen)));
}

function descendantIds(children: Map<string, QuestionFolderOut[]>, folderId: string): Set<string> {
  const result = new Set<string>();
  const stack = [...(children.get(folderId) ?? [])];
  while (stack.length > 0) {
    const folder = stack.pop();
    if (!folder || result.has(folder.id)) continue;
    result.add(folder.id);
    stack.push(...(children.get(folder.id) ?? []));
  }
  return result;
}

export interface MoveTarget {
  /** `null` = 移到根目录（顶层）。 */
  id: string | null;
  label: string;
}

/**
 * 「移动到…」弹层的合法目标：排除自身与全部子孙；目标层级 + 待移动子树高度超过
 * `MAX_FOLDER_DEPTH` 的目标也排除——与后端 `folder_depth_exceeded` 同一条规则的前端预判，
 * 服务端仍会在写入时兜底校验一次。
 */
export function validMoveTargets(folders: QuestionFolderOut[], folderId: string): MoveTarget[] {
  const children = folderChildren(folders);
  const excluded = descendantIds(children, folderId);
  excluded.add(folderId);
  const height = subtreeHeight(children, folderId);
  const levels = folderLevels(folders);

  const targets: MoveTarget[] = [];
  if (height <= MAX_FOLDER_DEPTH) targets.push({ id: null, label: "根目录（顶层）" });
  for (const folder of folders) {
    if (excluded.has(folder.id)) continue;
    const level = levels.get(folder.id) ?? 1;
    if (level + height > MAX_FOLDER_DEPTH) continue;
    targets.push({ id: folder.id, label: folderPath(folders, folder.id) });
  }
  return targets;
}

interface SmartSection {
  dimension: SmartDimension;
  label: string;
  unsetLabel: string;
  icon: LucideIcon;
  facets: (value: BankFacets) => FacetCount[];
}

const SMART_SECTIONS: SmartSection[] = [
  { dimension: "grade", label: "按年级", unsetLabel: "未设置年级", icon: GraduationCap, facets: (value) => value.grades },
  { dimension: "region", label: "按地区", unsetLabel: "未设置地区", icon: MapPin, facets: (value) => value.regions },
  { dimension: "textbook", label: "按教材", unsetLabel: "未设置教材", icon: Tags, facets: (value) => value.textbooks },
];

export function FolderTree({
  folders,
  facets,
  approvedTotal,
  activeFolderId,
  activeSmart,
  profile,
  onSelectFolder,
  onSelectSmart,
  onCreate,
  onRename,
  onMove,
  onDelete,
  onEditProfile,
}: FolderTreeProps) {
  const [openMoveFolderId, setOpenMoveFolderId] = useState<string | null>(null);

  /** 从当前所在位置新建文件夹：正浏览某个自建文件夹时新建其子文件夹，否则新建到根目录。 */
  const currentFolderId = activeFolderId && activeFolderId !== UNFILED ? activeFolderId : null;

  function handleCreate(parentId: string | null) {
    const name = window.prompt("新建文件夹名称");
    if (!name || !name.trim()) return;
    onCreate(parentId, name);
  }

  function handleRename(folder: QuestionFolderOut) {
    const name = window.prompt("重命名文件夹", folder.name);
    if (!name || !name.trim() || name.trim() === folder.name) return;
    onRename(folder.id, name);
  }

  function handleDelete(folder: QuestionFolderOut) {
    if (!window.confirm(`删除空文件夹“${folder.name}”？`)) return;
    onDelete(folder.id);
  }

  function toggleMovePopover(folderId: string) {
    setOpenMoveFolderId((current) => (current === folderId ? null : folderId));
  }

  function handleMoveSelect(folderId: string, targetParentId: string | null) {
    onMove(folderId, targetParentId);
    setOpenMoveFolderId(null);
  }

  function renderFolders(parentId: string | null, depth: number): ReactNode {
    return folders
      .filter((folder) => folder.parentId === parentId)
      .map((folder) => {
        const active = activeFolderId === folder.id;
        const moveOpen = openMoveFolderId === folder.id;
        const moveTargets = moveOpen ? validMoveTargets(folders, folder.id) : [];
        return (
          <div key={folder.id} className="bank-folder-node">
            <div className={`bank-folder-row${active ? " active" : ""}`} style={{ paddingLeft: `${8 + depth * 14}px` }}>
              <button type="button" onClick={() => onSelectFolder(folder.id)}>
                {active ? <FolderOpen size={15} /> : <Folder size={15} />}
                <span title={folder.name}>{folder.name}</span>
                <small>{folder.questionCount}</small>
              </button>
              <span className="bank-folder-actions">
                <button type="button" title="新建子文件夹" onClick={() => handleCreate(folder.id)}>
                  <FolderPlus size={11} />
                </button>
                <button type="button" title="重命名" onClick={() => handleRename(folder)}>
                  <Pencil size={11} />
                </button>
                <button type="button" title="移动到…" aria-expanded={moveOpen} onClick={() => toggleMovePopover(folder.id)}>
                  <Move size={11} />
                </button>
                <button type="button" title="删除空文件夹" onClick={() => handleDelete(folder)}>
                  <Trash2 size={11} />
                </button>
              </span>
            </div>
            {moveOpen && (
              <div className="bank-folder-move-menu" role="menu" aria-label={`移动"${folder.name}"到…`}>
                {moveTargets.length === 0 ? (
                  <p>没有可移动到的目标</p>
                ) : (
                  moveTargets.map((target) => (
                    <button
                      key={target.id ?? "__root__"}
                      type="button"
                      role="menuitem"
                      onClick={() => handleMoveSelect(folder.id, target.id)}
                    >
                      {target.label}
                    </button>
                  ))
                )}
              </div>
            )}
            {renderFolders(folder.id, depth + 1)}
          </div>
        );
      });
  }

  const allActive = activeFolderId === null && activeSmart === null;
  const unfiledActive = activeFolderId === UNFILED;

  return (
    <aside className="bank-folder-pane" aria-label="题库文件夹">
      <div className="folder-pane-heading">
        <strong>题库目录</strong>
        <button type="button" title="新建文件夹" onClick={() => handleCreate(currentFolderId)}>
          <FolderPlus size={15} />
        </button>
      </div>

      <nav className="bank-quick-links">
        <button type="button" className={allActive ? "active" : ""} onClick={() => onSelectFolder(null)}>
          <House size={15} />
          <span>全部题目</span>
          <small>{approvedTotal}</small>
        </button>
        <button type="button" className={unfiledActive ? "active" : ""} onClick={() => onSelectFolder(UNFILED)}>
          <Folder size={15} />
          <span>未分类</span>
        </button>
      </nav>

      <div className="folder-pane-scroll">
        <section className="folder-section">
          <div>
            <span>我的文件夹</span>
            <button type="button" onClick={() => handleCreate(currentFolderId)}>
              <FolderPlus size={12} /> 新建
            </button>
          </div>
          {folders.length > 0 ? renderFolders(null, 0) : <p>新建文件夹，把常用题目按备课习惯归档。</p>}
        </section>

        {SMART_SECTIONS.map((section) => {
          const Icon = section.icon;
          return (
            <details key={section.dimension} className="smart-folder-section" open={section.dimension === "grade"}>
              <summary>
                <Icon size={14} /> {section.label}
              </summary>
              <div>
                {section.facets(facets).map((facet) => {
                  const value = facet.value ?? UNSET;
                  const label = facet.value ?? section.unsetLabel;
                  const active = activeSmart?.dimension === section.dimension && activeSmart.value === value;
                  return (
                    <button
                      type="button"
                      key={value}
                      className={active ? "active" : ""}
                      onClick={() => onSelectSmart(section.dimension, value)}
                    >
                      <span>{label}</span>
                      <small>{facet.count}</small>
                    </button>
                  );
                })}
              </div>
            </details>
          );
        })}
      </div>

      <section className="teacher-profile-card">
        <button type="button" className="teacher-profile-summary" onClick={onEditProfile}>
          <span>
            <UserRound size={14} />
          </span>
          <div>
            <strong>我的教学画像</strong>
            <small>
              {profile.region} · {profile.textbook}
              {profile.grades.length > 0 ? ` · ${profile.grades.join("、")}` : ""}
            </small>
          </div>
          <ChevronRight size={13} />
        </button>
      </section>
    </aside>
  );
}
