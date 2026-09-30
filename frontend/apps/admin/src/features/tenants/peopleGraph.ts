/**
 * 租户「人员与班级关系」图的纯映射：`TenantPeopleOut` → `RelationGraph` 的列与边（14 G1）。
 * 四列：学校管理员 / 教师 / 班级 / 学生（每个班一个「人数」节点）。边：教师 → 班级（班主任 / 主讲 / 协助）、班级 → 该班学生节点。
 * 管理员与班级没有任何关系，所以第一列的节点是孤立的。没有班级 = 空态（不画图）。
 */
import type { PeopleMember, TenantPeople } from "@jianti/api-client";
import type { RelationColumn, RelationEdge, RelationNode } from "@jianti/ui";

export const userNodeId = (userId: string): string => `u:${userId}`;
export const classNodeId = (classId: string): string => `c:${classId}`;
export const studentsNodeId = (classId: string): string => `s:${classId}`;

export interface TeacherClassLink {
  isHead: boolean;
  role: "lead" | "assistant";
}

/** 班主任优先于任课角色：既是班主任又是主讲时只显示「班主任」。 */
export function teacherClassLabel(link: TeacherClassLink): string {
  if (link.isHead) return "班主任";
  return link.role === "lead" ? "主讲" : "协助";
}

function memberStatusText(status: PeopleMember["status"]): string | undefined {
  if (status === "disabled") return "已停用";
  if (status === "invited") return "待接受邀请";
  return undefined;
}

export interface PeopleGraph {
  columns: RelationColumn[];
  edges: RelationEdge[];
  /** 没有班级：页面显示空态而不是图。 */
  empty: boolean;
}

export function buildPeopleGraph(people: TenantPeople): PeopleGraph {
  const teachingCount = new Map<string, number>();
  for (const link of people.teacherClasses) teachingCount.set(link.userId, (teachingCount.get(link.userId) ?? 0) + 1);

  const memberNodes = (role: PeopleMember["role"], tone: RelationNode["tone"]): RelationNode[] =>
    people.members
      .filter((member) => member.role === role)
      .map((member) => {
        const status = memberStatusText(member.status);
        const teaching = teachingCount.get(member.userId) ?? 0;
        const subtitle = status ?? (role === "teacher" ? (teaching > 0 ? `任教 ${teaching} 个班` : "未任教") : undefined);
        return { id: userNodeId(member.userId), title: member.displayName, subtitle, tone };
      });

  const classNodes: RelationNode[] = people.classes.map((cls) => ({
    id: classNodeId(cls.id),
    title: cls.name,
    subtitle: [cls.grade, cls.subject, cls.archived ? "已归档" : null].filter(Boolean).join(" · ") || undefined,
    tone: "teal",
  }));

  const studentNodes: RelationNode[] = people.classes
    .filter((cls) => cls.studentCount > 0)
    .map((cls) => ({
      id: studentsNodeId(cls.id),
      title: `${cls.studentCount} 名学生`,
      subtitle: `其中 ${cls.linkedStudentCount} 人已开通账号`,
      tone: "plum",
    }));

  const edges: RelationEdge[] = [];
  const seen = new Set<string>();
  const push = (from: string, to: string, label: string) => {
    const key = `${from}>${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, label });
  };
  const headOf = new Map(people.classes.map((cls) => [cls.id, cls.headTeacherId] as const));
  for (const link of people.teacherClasses) {
    const head = link.isHead || headOf.get(link.classId) === link.userId;
    push(userNodeId(link.userId), classNodeId(link.classId), teacherClassLabel({ isHead: head, role: link.role }));
  }
  // 班主任只记在班级上、没有任教行时，也要连一条线。
  for (const cls of people.classes) {
    if (cls.headTeacherId) push(userNodeId(cls.headTeacherId), classNodeId(cls.id), "班主任");
  }
  for (const cls of people.classes) {
    if (cls.studentCount > 0) push(classNodeId(cls.id), studentsNodeId(cls.id), "");
  }

  return {
    columns: [
      { key: "admins", title: "学校管理员", nodes: memberNodes("school_admin", "violet") },
      { key: "teachers", title: "教师", nodes: memberNodes("teacher", "blue") },
      { key: "classes", title: "班级", nodes: classNodes },
      { key: "students", title: "学生", nodes: studentNodes },
    ],
    // 空标签不画（RelationGraph 只对有 label 的边写文字）。
    edges: edges.map((edge) => (edge.label ? edge : { from: edge.from, to: edge.to })),
    empty: people.classes.length === 0,
  };
}

export function peopleSummary(people: TenantPeople): string {
  const { counts } = people;
  const students = counts.studentsWithAccount + counts.studentsRosterOnly;
  return `${counts.admins} 位管理员 · ${counts.teachers} 位教师 · ${counts.classes} 个班级 · ${students} 名学生（${counts.studentsWithAccount} 人已开通账号）`;
}

export const MEMBER_ROLE_LABEL: Record<PeopleMember["role"], string> = {
  school_admin: "学校管理员",
  teacher: "教师",
  student: "学生",
};

export const MEMBER_STATUS_VIEW: Record<PeopleMember["status"], { label: string; tone: "green" | "orange" | "gray" }> = {
  active: { label: "正常", tone: "green" },
  invited: { label: "待接受邀请", tone: "gray" },
  disabled: { label: "已停用", tone: "orange" },
};

export type MemberRoleFilter = "" | PeopleMember["role"];

export function filterMembers(members: readonly PeopleMember[], role: MemberRoleFilter): PeopleMember[] {
  return role ? members.filter((member) => member.role === role) : [...members];
}
