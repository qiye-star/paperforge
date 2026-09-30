import { useAudience } from "../../audience";
import { OpsQuotas } from "./OpsQuotas";
import { SchoolQuotas } from "./SchoolQuotas";

/** `/quotas`：运营按租户增删改配额；校管只读查看本校额度。两个子视图各自取数。 */
export default function QuotasPage() {
  const audience = useAudience();
  if (audience === "ops") return <OpsQuotas />;
  if (audience === "school") return <SchoolQuotas />;
  return null;
}
