/**
 * `/tags` 标签体系（docs/plan/14 Wave D · D2/D5，docs/rebuild/14 §4.2）：运营和校管共用一个路径、两套内容——
 * 运营维护 `/platform/tag-catalog` 的平台目录；校管看 `/school/tag-catalog` 的合并视图（平台标签只读 + 本校扩充可编辑）。
 */
import { Tags } from "lucide-react";

import { PageHeader } from "@jianti/ui";

import { useAudience } from "../../audience";
import { TagCatalogEditor } from "./TagCatalogEditor";
import "./tags.css";

export default function TagsPage() {
  const audience = useAudience();
  if (audience === null) return null;
  const ops = audience === "ops";
  return (
    <div className="page-shell tags-page">
      <PageHeader
        title={ops ? "标签体系（平台目录）" : "标签体系"}
        icon={<Tags />}
        summary={
          <span>
            {ops
              ? "按学科和学段维护所有学校共用的标签树。被题目使用的标签不能改名或删除，只能停用。"
              : "平台标签由运营统一维护，这里只读；你可以在此基础上扩充本校自己的标签。"}
          </span>
        }
      />
      <TagCatalogEditor scope={ops ? "platform" : "school"} />
    </div>
  );
}
