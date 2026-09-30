import { PlaceholderPage } from "@jianti/ui";

import { useAudience } from "./audience";
import { pageTitle } from "./nav";

/** 各业务页落地前的占位体；标题随使用者类型变（校管看到「用户管理（教师）」）。 */
export function AdminPlaceholder({ path }: { path: string }) {
  const audience = useAudience();
  return <PlaceholderPage title={audience ? pageTitle(audience, path) : ""} />;
}
