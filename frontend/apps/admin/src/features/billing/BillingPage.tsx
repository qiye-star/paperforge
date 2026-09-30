import { useAudience } from "../../audience";
import { OpsBilling } from "./OpsBilling";
import { SchoolBilling } from "./SchoolBilling";

/** `/billing`：运营看全平台账单，校管看本校用量。两个子视图各自取数，避免用错端点。 */
export default function BillingPage() {
  const audience = useAudience();
  if (audience === "ops") return <OpsBilling />;
  if (audience === "school") return <SchoolBilling />;
  return null;
}
