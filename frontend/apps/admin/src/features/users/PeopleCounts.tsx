/** 人员计数指标条（管理员 / 教师 / 班级 / 学生）。数字用 CountUp，学生卡片写明开通账号与仅名册的拆分。 */
import { CountUp } from "@jianti/ui";

import type { SchoolPeopleCounts } from "./schoolPeopleGraph";

export function PeopleCounts({ counts }: { counts: SchoolPeopleCounts }) {
  const cards: { key: string; label: string; value: number; hint?: string }[] = [
    { key: "admins", label: "管理员", value: counts.admins },
    { key: "teachers", label: "教师", value: counts.teachers, hint: "含已停用" },
    { key: "classes", label: "班级", value: counts.classes },
    {
      key: "students",
      label: "学生",
      value: counts.students,
      hint: `已开通账号 ${counts.studentsWithAccount} · 仅名册 ${counts.studentsRosterOnly}`,
    },
  ];
  return (
    <ul className="people-counts" aria-label="人员计数">
      {cards.map((card) => (
        <li key={card.key} className="people-count" data-people-count={card.key}>
          <span className="people-count-label">{card.label}</span>
          <b className="people-count-value">
            <CountUp value={card.value} />
          </b>
          {card.hint ? <small>{card.hint}</small> : null}
        </li>
      ))}
    </ul>
  );
}
