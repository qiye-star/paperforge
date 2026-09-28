/**
 * 09c §4.0：<LazyMotion strict> + <MotionConfig reducedMotion="user">。strict 意味着全仓只用 m.*，写了 motion.* 会直接抛错。
 * 生产环境 features 缺省为异步加载 motionFeatures；测试（test-utils 的 createUiMount）传同步的 domMax。
 */
import { LazyMotion, MotionConfig } from "motion/react";
import type { ComponentProps, ReactNode } from "react";

export type MotionFeatures = ComponentProps<typeof LazyMotion>["features"];

const loadFeatures: MotionFeatures = () => import("./motionFeatures").then((mod) => mod.default);

export function MotionProvider({ children, features = loadFeatures }: { children: ReactNode; features?: MotionFeatures }) {
  return (
    <LazyMotion features={features} strict>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </LazyMotion>
  );
}
