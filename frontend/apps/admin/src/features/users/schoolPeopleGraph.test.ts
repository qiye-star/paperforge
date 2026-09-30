import { describe, expect, it } from "vitest";

import type { SchoolMember, SchoolPeople } from "@jianti/api-client";

import { schoolPeopleGraph, teacherRelations, teacherSubgraph, teachingRoleLabel } from "./schoolPeopleGraph";

const PEOPLE: SchoolPeople = {
  members: [
    { userId: "a1", displayName: "管理员甲", email: null, role: "school_admin", status: "active" },
    { userId: "t1", displayName: "李老师", email: "li@x.cn", role: "teacher", status: "active" },
    { userId: "t2", displayName: "王老师", email: null, role: "teacher", status: "disabled" },
  ],
  classes: [
    { id: "c1", name: "高一 1 班", grade: "高一", schoolYear: "2026-2027", archived: false, headTeacherId: "t1", studentCount: 42, linkedStudentCount: 40, subject: null },
    { id: "c2", name: "高一 2 班", grade: "高一", schoolYear: "2026-2027", archived: true, headTeacherId: null, studentCount: 30, linkedStudentCount: 0, subject: null },
  ],
  teacherClasses: [
    { userId: "t1", classId: "c1", role: "lead", isHead: true },
    { userId: "t1", classId: "c2", role: "assistant", isHead: false },
    { userId: "t2", classId: "c1", role: "assistant", isHead: false },
    { userId: "a1", classId: "c1", role: "lead", isHead: false },
    { userId: "t1", classId: "ghost", role: "lead", isHead: false },
  ],
  counts: { admins: 1, teachers: 2, studentsWithAccount: 40, studentsRosterOnly: 32, classes: 2 },
  truncated: false,
};

describe("schoolPeopleGraph", () => {
  it("maps teachers and classes to two columns and labelled edges, ignoring admins and dangling links", () => {
    const graph = schoolPeopleGraph(PEOPLE);
    expect(graph.columns.map((column) => column.key)).toEqual(["teachers", "classes"]);
    expect(graph.columns[0]!.nodes.map((node) => node.id)).toEqual(["t:t1", "t:t2"]);
    expect(graph.columns[0]!.nodes[1]!.subtitle).toBe("已停用");
    expect(graph.columns[1]!.nodes[1]!.subtitle).toBe("高一 · 30 人 · 已归档");
    expect(graph.edges).toEqual([
      { from: "t:t1", to: "c:c1", label: "班主任" },
      { from: "t:t1", to: "c:c2", label: "协助" },
      { from: "t:t2", to: "c:c1", label: "协助" },
    ]);
  });

  it("sums students from account and roster-only counts", () => {
    expect(schoolPeopleGraph(PEOPLE).counts).toEqual({
      admins: 1,
      teachers: 2,
      classes: 2,
      students: 72,
      studentsWithAccount: 40,
      studentsRosterOnly: 32,
    });
  });

  it("labels the head teacher before lead / assistant", () => {
    expect(teachingRoleLabel({ role: "assistant", isHead: true })).toBe("班主任");
    expect(teachingRoleLabel({ role: "lead", isHead: false })).toBe("主讲");
    expect(teachingRoleLabel({ role: "assistant", isHead: false })).toBe("协助");
  });

  it("builds a one-teacher subgraph", () => {
    const sub = teacherSubgraph(PEOPLE, "t2");
    expect(sub.columns[0]!.nodes.map((node) => node.id)).toEqual(["t:t2"]);
    expect(sub.columns[1]!.nodes.map((node) => node.id)).toEqual(["c:c1"]);
    expect(sub.edges).toHaveLength(1);
  });
});

describe("teacherRelations", () => {
  const member: SchoolMember = {
    userId: "t1",
    displayName: "李老师",
    email: null,
    role: "teacher",
    status: "active",
    classes: [{ classId: "c9", name: "初二 3 班", role: "assistant", isHead: false }],
  };

  it("prefers people data, head teacher first", () => {
    const rows = teacherRelations(PEOPLE, member);
    expect(rows.map((row) => [row.name, row.roleLabel, row.meta])).toEqual([
      ["高一 1 班", "班主任", "高一 · 42 人"],
      ["高一 2 班", "协助", "高一 · 30 人 · 已归档"],
    ]);
  });

  it("falls back to the member row classes while people is unavailable", () => {
    expect(teacherRelations(undefined, member)).toEqual([
      { classId: "c9", name: "初二 3 班", meta: "", roleLabel: "协助", isHead: false },
    ]);
  });
});
