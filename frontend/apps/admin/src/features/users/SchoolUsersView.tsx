/**
 * 校管视角的「教师管理」——占位分支，Wave C（C1 成员与邀请）在这里落地。
 * 与运营视角（`PlatformUsersView`）完全分离：不共享数据钩子，接口也不同（`/school/*` 与 `/platform/*`）。
 */
import { AdminPlaceholder } from "../../AdminPlaceholder";

export function SchoolUsersView() {
  return <AdminPlaceholder path="/users" />;
}
