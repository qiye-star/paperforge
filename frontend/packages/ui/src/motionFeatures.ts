// motionFeatures.ts —— 只被 MotionProvider 动态 import，domMax 因此单独成包、按需加载（规格 11.4）。
import { domMax } from "motion/react";

export default domMax;
