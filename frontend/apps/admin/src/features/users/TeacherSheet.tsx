/**
 * 教师详情抽屉：账号信息、任教关系（迷你关系图 + 班级列表，数据来自 GET /school/people）、重置密码 / 停用 / 启用。
 * 只有「教师」身份、且账号已就绪（正常 / 已停用）才能重置密码；管理员与待接受邀请的成员不出现该按钮。
 */
import { KeyRound } from "lucide-react";

import type { SchoolMember, SchoolPeople } from "@jianti/api-client";
import { RelationGraph, Sheet } from "@jianti/ui";

import { schoolMemberStatusLabel, schoolRoleLabel } from "./schoolUsersModel";
import { teacherRelations, teacherSubgraph } from "./schoolPeopleGraph";

export function canResetMemberPassword(member: Pick<SchoolMember, "role" | "status">): boolean {
  return member.role === "teacher" && member.status !== "invited";
}

export interface TeacherSheetProps {
  member: SchoolMember | null;
  people: SchoolPeople | undefined;
  peopleLoading: boolean;
  onClose: () => void;
  onResetPassword: (member: SchoolMember) => void;
  onDisable: (member: SchoolMember) => void;
  onEnable: (member: SchoolMember) => void;
  busy: boolean;
}

export function TeacherSheet({ member, people, peopleLoading, onClose, onResetPassword, onDisable, onEnable, busy }: TeacherSheetProps) {
  return (
    <Sheet
      open={member !== null}
      onClose={onClose}
      width={520}
      minWidth={400}
      maxWidth={720}
      title={member?.displayName ?? "教师详情"}
      className="teacher-sheet"
      footer={
        member ? (
          <div className="teacher-sheet-foot">
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
            {canResetMemberPassword(member) ? (
              <button type="button" className="btn" disabled={busy} onClick={() => onResetPassword(member)}>
                <KeyRound size={14} aria-hidden="true" /> 重置密码
              </button>
            ) : null}
            {member.status === "disabled" ? (
              <button type="button" className="btn" disabled={busy} onClick={() => onEnable(member)}>
                启用
              </button>
            ) : member.status === "active" ? (
              <button type="button" className="btn" disabled={busy} onClick={() => onDisable(member)}>
                停用
              </button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {member ? <TeacherBody member={member} people={people} peopleLoading={peopleLoading} /> : null}
    </Sheet>
  );
}

function TeacherBody({ member, people, peopleLoading }: { member: SchoolMember; people: SchoolPeople | undefined; peopleLoading: boolean }) {
  const relations = teacherRelations(people, member);
  const subgraph = people && relations.length > 0 ? teacherSubgraph(people, member.userId) : null;
  return (
    <div className="teacher-detail" data-teacher-detail={member.userId}>
      <dl className="teacher-facts">
        <div>
          <dt>邮箱</dt>
          <dd>{member.email ?? "未填写邮箱"}</dd>
        </div>
        <div>
          <dt>身份</dt>
          <dd>{schoolRoleLabel(member.role)}</dd>
        </div>
        <div>
          <dt>状态</dt>
          <dd>{schoolMemberStatusLabel(member.status)}</dd>
        </div>
      </dl>

      <section aria-label="任教关系">
        <h3>任教关系</h3>
        {subgraph ? (
          <RelationGraph className="teacher-graph" aria-label={`${member.displayName}的任教关系`} columns={subgraph.columns} edges={subgraph.edges} />
        ) : null}
        {relations.length === 0 ? (
          <p className="muted">{peopleLoading ? "正在读取任教关系…" : "还没有任教班级。在「班级与学生」里指定任教教师后会出现在这里。"}</p>
        ) : (
          <ul className="teacher-classes">
            {relations.map((item) => (
              <li key={item.classId}>
                <b>{item.name}</b>
                <span className={`pill ${item.isHead ? "dark" : "gray"}`}>{item.roleLabel}</span>
                {item.meta ? <small>{item.meta}</small> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
