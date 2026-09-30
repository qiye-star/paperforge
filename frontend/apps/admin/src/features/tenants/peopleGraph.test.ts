/** 人员关系图的纯映射：TenantPeopleOut → RelationGraph 的列与边。 */
import { describe, expect, it } from "vitest";

import type { TenantPeople } from "@jianti/api-client";
import { highlightSet } from "@jianti/ui";

import { buildPeopleGraph, classNodeId, filterMembers, peopleSummary, studentsNodeId, teacherClassLabel, userNodeId } from "./peopleGraph";

function people(patch: Partial<TenantPeople> = {}): TenantPeople {
  return {
    classes: [
      { id: "c1", name: "七(1)班", grade: "七年级", schoolYear: "2026", headTeacherId: "t1", studentCount: 40, linkedStudentCount: 32, archived: false, subject: null },
      { id: "c2", name: "七(2)班", grade: "七年级", schoolYear: "2026", headTeacherId: null, studentCount: 0, linkedStudentCount: 0, archived: true, subject: "数学" },
    ],
    counts: { admins: 1, teachers: 2, classes: 2, studentsWithAccount: 32, studentsRosterOnly: 8 },
    members: [
      { userId: "a1", displayName: "管理员甲", email: "a@x.cn", role: "school_admin", status: "active" },
      { userId: "t1", displayName: "李老师", email: "li@x.cn", role: "teacher", status: "active" },
      { userId: "t2", displayName: "王老师", email: null, role: "teacher", status: "disabled" },
      { userId: "s1", displayName: "学生甲", email: null, role: "student", status: "active" },
    ],
    teacherClasses: [
      { userId: "t1", classId: "c1", role: "lead", isHead: true },
      { userId: "t2", classId: "c1", role: "assistant", isHead: false },
      { userId: "t2", classId: "c2", role: "lead", isHead: false },
    ],
    truncated: false,
    ...patch,
  };
}

describe("buildPeopleGraph", () => {
  it("makes four columns in order: 学校管理员 / 教师 / 班级 / 学生 (students are members of the roster, not nodes)", () => {
    const graph = buildPeopleGraph(people());
    expect(graph.columns.map((column) => column.title)).toEqual(["学校管理员", "教师", "班级", "学生"]);
    expect(graph.columns[0]!.nodes.map((node) => node.title)).toEqual(["管理员甲"]);
    expect(graph.columns[1]!.nodes.map((node) => node.title)).toEqual(["李老师", "王老师"]);
    expect(graph.columns[2]!.nodes.map((node) => node.title)).toEqual(["七(1)班", "七(2)班"]);
  });

  it("makes one head-count node per class that has students, with the linked-accounts subtitle", () => {
    const students = buildPeopleGraph(people()).columns[3]!.nodes;
    expect(students).toHaveLength(1);
    expect(students[0]).toMatchObject({ id: studentsNodeId("c1"), title: "40 名学生", subtitle: "其中 32 人已开通账号" });
  });

  it("labels teacher→class edges 班主任 / 协助 / 主讲, head winning over the teaching role", () => {
    const { edges } = buildPeopleGraph(people());
    const label = (from: string, to: string) => edges.find((edge) => edge.from === userNodeId(from) && edge.to === classNodeId(to))?.label;
    expect(label("t1", "c1")).toBe("班主任");
    expect(label("t2", "c1")).toBe("协助");
    expect(label("t2", "c2")).toBe("主讲");
    expect(teacherClassLabel({ isHead: true, role: "assistant" })).toBe("班主任");
  });

  it("links class → its students node, and adds a 班主任 edge when only the class records the head teacher", () => {
    const graph = buildPeopleGraph(people({ teacherClasses: [] }));
    expect(graph.edges).toContainEqual({ from: userNodeId("t1"), to: classNodeId("c1"), label: "班主任" });
    expect(graph.edges).toContainEqual({ from: classNodeId("c1"), to: studentsNodeId("c1") });
    // 没有学生的班不产生学生节点，也就没有这条边。
    expect(graph.edges.some((edge) => edge.to === studentsNodeId("c2"))).toBe(false);
  });

  it("never duplicates an edge when the head is both in teacherClasses and on the class", () => {
    const edges = buildPeopleGraph(people()).edges.filter((edge) => edge.from === userNodeId("t1") && edge.to === classNodeId("c1"));
    expect(edges).toHaveLength(1);
  });

  it("gives teachers a status or a teaching count, and marks archived classes", () => {
    const graph = buildPeopleGraph(people());
    const teachers = graph.columns[1]!.nodes;
    expect(teachers[0]!.subtitle).toBe("任教 1 个班");
    expect(teachers[1]!.subtitle).toBe("已停用");
    expect(graph.columns[2]!.nodes[1]!.subtitle).toBe("七年级 · 数学 · 已归档");
  });

  it("node ids are unique across all columns", () => {
    const ids = buildPeopleGraph(people()).columns.flatMap((column) => column.nodes.map((node) => node.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is empty (page shows the empty state) when the tenant has no classes", () => {
    const graph = buildPeopleGraph(people({ classes: [], teacherClasses: [] }));
    expect(graph.empty).toBe(true);
    expect(graph.columns[2]!.nodes).toEqual([]);
    expect(graph.columns[3]!.nodes).toEqual([]);
    expect(buildPeopleGraph(people()).empty).toBe(false);
  });

  it("feeds the shared highlightSet: picking a teacher lights their classes and those classes' student node", () => {
    const graph = buildPeopleGraph(people());
    const order = graph.columns.map((column) => column.nodes.map((node) => node.id));
    const lit = highlightSet(graph.edges, order, userNodeId("t1"));
    expect([...lit.nodes].sort()).toEqual([classNodeId("c1"), studentsNodeId("c1"), userNodeId("t1")].sort());
  });
});

describe("peopleSummary / filterMembers", () => {
  it("summarises counts with the students-with-account split", () => {
    expect(peopleSummary(people())).toBe("1 位管理员 · 2 位教师 · 2 个班级 · 40 名学生（32 人已开通账号）");
  });

  it("filters members by role, empty filter keeps everyone", () => {
    const members = people().members;
    expect(filterMembers(members, "")).toHaveLength(4);
    expect(filterMembers(members, "teacher").map((member) => member.userId)).toEqual(["t1", "t2"]);
    expect(filterMembers(members, "student")).toHaveLength(1);
  });
});
