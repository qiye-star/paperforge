/** `/users`：同一路径按使用者类型出两套页面——运营看全平台用户，校管看本校教师（Wave C 填充）。 */
import { useAudience } from "../../audience";
import { PlatformUsersView } from "./PlatformUsersView";
import { SchoolUsersView } from "./SchoolUsersView";

export default function UsersPage() {
  const audience = useAudience();
  if (audience === "ops") return <PlatformUsersView />;
  if (audience === "school") return <SchoolUsersView />;
  return null;
}
