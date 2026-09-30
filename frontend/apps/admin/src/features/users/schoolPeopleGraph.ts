/**
 * 校管「人员关系」的纯映射（GET /school/people → RelationGraph 的列与边）。零 IO。
 *
 * 两层：教师 → 班级（边标签 = 班主任 / 主讲 / 协助）。学生只有计数（接口不列名单），
 * 计数放在 `counts` 里由页面用指标条呈现；管理员同理。节点 id 加前缀避免教师 / 班级 id 撞车。
 */
import type { RelationColumn, RelationEdge } from "@jianti/ui";
import type { SchoolMember, SchoolPeople, SchoolPeopleTeacherClass } from "@jianti/api-client";

export const teacherNodeId = (userId: string) => `t:${userId}`;
export const classNodeId = (classId: string) => `c:${classId}`;

export interface SchoolPeopleCounts {
  admins: number;
  teachers: number;
  classes: number;
  students: number;
  studentsWithAccount: number;
  studentsRosterOnly: number;
}

export interface SchoolPeopleGraph {
  columns: RelationColumn[];
  edges: RelationEdge[];
  counts: SchoolPeopleCounts;
  truncated: boolean;
}

/** 任教关系的边 / 徽标文案：班主任优先，其次主讲 / 协助。 */
export function teachingRoleLabel(link: Pick<SchoolPeopleTeacherClass, "role" | "isHead">): string {
  if (link.isHead) return "班主任";
  return link.role === "assistant" ? "协助" : "主讲";
}

function classSubtitle(item: SchoolPeople["classes"][number]): string {
  return [item.grade, `${item.studentCount} 人`, item.archived ? "已归档" : null].filter(Boolean).join(" · ");
}

export function schoolPeopleGraph(people: SchoolPeople): SchoolPeopleGraph {
  const teachers = people.members.filter((member) => member.role === "teacher");
  const teacherIds = new Set(teachers.map((member) => member.userId));
  const classIds = new Set(people.classes.map((item) => item.id));
  const edges: RelationEdge[] = people.teacherClasses
    .filter((link) => teacherIds.has(link.userId) && classIds.has(link.classId))
    .map((link) => ({ from: teacherNodeId(link.userId), to: classNodeId(link.classId), label: teachingRoleLabel(link) }));

  return {
    columns: [
      {
        key: "teachers",
        title: "教师",
        nodes: teachers.map((member) => ({
          id: teacherNodeId(member.userId),
          title: member.displayName,
          subtitle: member.status === "disabled" ? "已停用" : undefined,
          tone: "blue" as const,
        })),
      },
      {
        key: "classes",
        title: "班级",
        nodes: people.classes.map((item) => ({
          id: classNodeId(item.id),
          title: item.name,
          subtitle: classSubtitle(item),
          tone: "teal" as const,
        })),
      },
    ],
    edges,
    counts: {
      admins: people.counts.admins,
      teachers: people.counts.teachers,
      classes: people.counts.classes,
      students: people.counts.studentsWithAccount + people.counts.studentsRosterOnly,
      studentsWithAccount: people.counts.studentsWithAccount,
      studentsRosterOnly: people.counts.studentsRosterOnly,
    },
    truncated: people.truncated,
  };
}

export interface TeacherRelation {
  classId: string;
  name: string;
  /** 「高一 · 42 人」这类补充说明；people 数据缺失时为空。 */
  meta: string;
  roleLabel: string;
  isHead: boolean;
}

/**
 * 某位教师的任教关系。优先用 `/school/people`（有年级与人数），people 还没加载 / 读取失败时退回成员行自带的 classes。
 * 班主任在前，其余按班级名自然序。
 */
export function teacherRelations(people: SchoolPeople | undefined, member: SchoolMember): TeacherRelation[] {
  let rows: TeacherRelation[];
  if (people) {
    const byId = new Map(people.classes.map((item) => [item.id, item]));
    rows = people.teacherClasses
      .filter((link) => link.userId === member.userId && byId.has(link.classId))
      .map((link) => {
        const item = byId.get(link.classId)!;
        return { classId: link.classId, name: item.name, meta: classSubtitle(item), roleLabel: teachingRoleLabel(link), isHead: link.isHead };
      });
  } else {
    rows = member.classes.map((item) => ({
      classId: item.classId,
      name: item.name,
      meta: "",
      roleLabel: teachingRoleLabel(item),
      isHead: item.isHead,
    }));
  }
  return rows.sort((a, b) => Number(b.isHead) - Number(a.isHead) || a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
}

/** 只含一位教师及其班级的子图（教师详情抽屉里的迷你关系图）。 */
export function teacherSubgraph(people: SchoolPeople, userId: string): Pick<SchoolPeopleGraph, "columns" | "edges"> {
  const full = schoolPeopleGraph(people);
  const edges = full.edges.filter((edge) => edge.from === teacherNodeId(userId));
  const linked = new Set(edges.map((edge) => edge.to));
  return {
    columns: [
      { ...full.columns[0]!, nodes: full.columns[0]!.nodes.filter((node) => node.id === teacherNodeId(userId)) },
      { ...full.columns[1]!, nodes: full.columns[1]!.nodes.filter((node) => linked.has(node.id)) },
    ],
    edges,
  };
}
