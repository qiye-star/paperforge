/**
 * 「人员关系」抽屉：人员计数 + 教师 → 班级 的分层关系图（GET /school/people）。
 * 点教师高亮其班级，点班级高亮任教的教师。学生只有计数（接口不列名单），名单在「学生」页签里按班级看。
 */
import { useMemo, useState } from "react";

import { useSchoolPeople } from "@jianti/api-client";
import { EmptyState, RelationGraph, SegmentedControl, Sheet, SkeletonRows } from "@jianti/ui";

import { SchoolLoadError } from "../shared/SchoolLoadError";
import { PeopleCounts } from "./PeopleCounts";
import { schoolPeopleGraph } from "./schoolPeopleGraph";

const SCOPE_OPTIONS = [
  { value: "active" as const, label: "在教班级" },
  { value: "all" as const, label: "含已归档" },
];

export interface PeopleRelationSheetProps {
  open: boolean;
  onClose: () => void;
}

export function PeopleRelationSheet({ open, onClose }: PeopleRelationSheetProps) {
  const [scope, setScope] = useState<"active" | "all">("active");
  const people = useSchoolPeople({ includeArchived: scope === "all", enabled: open });
  const graph = useMemo(() => (people.data ? schoolPeopleGraph(people.data) : null), [people.data]);

  return (
    <Sheet open={open} onClose={onClose} width={860} minWidth={560} maxWidth={1100} title="人员关系" className="people-sheet">
      <div className="people-sheet-body">
        <div className="people-sheet-tools">
          <SegmentedControl id="people-scope" ariaLabel="班级范围" value={scope} onChange={setScope} options={SCOPE_OPTIONS} size="sm" />
        </div>
        {people.isError ? (
          <SchoolLoadError title="人员关系读取失败" onRetry={() => void people.refetch()} />
        ) : !graph ? (
          <SkeletonRows rows={4} variant="doc" label="正在读取人员关系" />
        ) : (
          <>
            <PeopleCounts counts={graph.counts} />
            {graph.truncated ? <p className="people-note">人员较多，图中只显示每类前 500 位；完整名单请到列表里查看。</p> : null}
            <RelationGraph
              aria-label="教师与班级的任教关系"
              columns={graph.columns}
              edges={graph.edges}
              empty={<EmptyState title="还没有教师或班级" description="邀请教师、创建班级并指定任教教师后，这里会出现关系图。" />}
            />
            <p className="people-note">点一位教师或一个班级，查看与它相连的任教关系。</p>
          </>
        )}
      </div>
    </Sheet>
  );
}
