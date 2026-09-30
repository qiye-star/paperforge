import { getSession, subscribeSession, type SessionState } from "@jianti/api-client";
import { useEffect, useState } from "react";

import { audienceForPool, type Audience } from "./nav";

/** 当前会话属于哪类使用者（按认证池）；没有会话时为 null。 */
export function useAudience(): Audience | null {
  const [session, setSession] = useState<SessionState | null>(() => getSession());
  useEffect(() => subscribeSession(setSession), []);
  return session ? audienceForPool(session.user.pool) : null;
}
