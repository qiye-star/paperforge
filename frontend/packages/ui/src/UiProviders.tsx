// UiProviders.tsx —— 三个应用在路由根外包一层（T7 接进 main.tsx）；测试的 createUiMount 也用它。
import type { ReactNode } from "react";

import { DialogProvider } from "./DialogProvider";
import { MotionProvider, type MotionFeatures } from "./MotionProvider";
import { ToastProvider } from "./Toast";

export function UiProviders({ children, motionFeatures }: { children: ReactNode; motionFeatures?: MotionFeatures }) {
  return (
    <MotionProvider features={motionFeatures}>
      <ToastProvider>
        <DialogProvider>{children}</DialogProvider>
      </ToastProvider>
    </MotionProvider>
  );
}
