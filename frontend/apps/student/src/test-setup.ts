/**
 * 09c §4.0：测试不等动画（照 apps/teacher/src/test-setup.ts）。skipAnimations 下 motion 的动画当帧跳到终态；
 * AnimatePresence 的卸载仍在下一帧，断言「已关闭」之前用 `@jianti/ui/test-utils` 的 flushMotion()。
 */
import { MotionGlobalConfig } from "motion/react";

MotionGlobalConfig.skipAnimations = true;
