/**
 * 校管视角的「教师与学生」（docs/rebuild/14 §3.1）：页签「教师 | 学生」+ 页面级「人员关系」抽屉。
 * - 教师：成员表 / 待接受邀请 / 邀请 / 停用启用 / 重置密码 / 教师详情（任教关系）。
 * - 学生：按班级看名册的账号状态，已开通账号的学生可重置密码。
 * 与运营视角（`PlatformUsersView`）互不共享数据钩子（接口是 `/school/*`）。
 */
import { useState } from "react";
import { Network, UserPlus, Users } from "lucide-react";

import { useCreateSchoolInvitation, useSchoolPeople } from "@jianti/api-client";
import { PageHeader, SegmentedControl } from "@jianti/ui";

import { InviteTeacherDialog } from "./InviteTeacherDialog";
import { PeopleRelationSheet } from "./PeopleRelationSheet";
import { SchoolStudentsPanel } from "./SchoolStudentsPanel";
import { SchoolTeachersPanel } from "./SchoolTeachersPanel";
import "./users.css";
import "./school-users.css";

type Tab = "teachers" | "students";

const TABS = [
  { value: "teachers" as const, label: "教师" },
  { value: "students" as const, label: "学生" },
];

export function SchoolUsersView() {
  const [tab, setTab] = useState<Tab>("teachers");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [relationOpen, setRelationOpen] = useState(false);
  const create = useCreateSchoolInvitation();
  const people = useSchoolPeople();

  // 回执里有一次性初始密码：对话框一关就把 mutation 清掉，不让它留在 mutation 缓存里（observer 挂在整页上，
  // `gcTime: 0` 要等卸载才生效）。
  const resetCreate = create.reset;
  function closeInvite() {
    setInviteOpen(false);
    resetCreate();
  }

  return (
    <div className="page-shell users-page" data-users-audience="school">
      <PageHeader
        title="教师与学生"
        icon={<Users size={20} aria-hidden="true" />}
        summary="教师账号、任教关系与学生账号"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setRelationOpen(true)}>
              <Network size={14} aria-hidden="true" /> 人员关系
            </button>
            {tab === "teachers" ? (
              <button type="button" className="btn btn-primary" onClick={() => setInviteOpen(true)}>
                <UserPlus size={14} aria-hidden="true" /> 邀请教师
              </button>
            ) : null}
          </>
        }
      />

      <SegmentedControl id="school-people-tab" ariaLabel="教师或学生" value={tab} onChange={setTab} options={TABS} />

      {tab === "teachers" ? <SchoolTeachersPanel people={people.data} peopleLoading={people.isPending} /> : <SchoolStudentsPanel />}

      <InviteTeacherDialog open={inviteOpen} onClose={closeInvite} create={create.mutateAsync} />
      <PeopleRelationSheet open={relationOpen} onClose={() => setRelationOpen(false)} />
    </div>
  );
}
