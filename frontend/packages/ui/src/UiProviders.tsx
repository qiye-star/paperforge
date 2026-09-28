// UiProviders.tsx —— 三个应用在路由根外包一层。T4 会在里面加 DialogProvider 与 ToastProvider。
import type { ReactNode } from "react";

import { MotionProvider, type MotionFeatures } from "./MotionProvider";

export function UiProviders({ children, motionFeatures }: { children: ReactNode; motionFeatures?: MotionFeatures }) {
  return <MotionProvider features={motionFeatures}>{children}</MotionProvider>;
}
