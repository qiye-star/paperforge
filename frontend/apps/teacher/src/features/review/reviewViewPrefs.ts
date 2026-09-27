/**
 * 审核台的本机视图偏好 —— docs/rebuild/10e §四.3（决策 36）「视图菜单『显示连线』，只记在本机」。
 *
 * 只是这台电脑上的显示习惯，不是文档数据：不进 reducer（不跟着撤销 / 重取走）、不上服务端。`localStorage` 可能
 * 整个不可用（隐私模式、禁用了站点数据、配额满、测试环境），**每一次读写都包 try/catch**：读不到就用默认值（开），
 * 写不进去就只在这一次会话里生效——绝不因为一个显示偏好让审核台崩掉。
 */

const SHOW_CONNECTORS_KEY = "jianti.review.showConnectors";

/** 「显示连线」：默认开；只有明确存过 `"0"` 才是关。 */
export function readShowConnectors(): boolean {
  try {
    return globalThis.localStorage?.getItem(SHOW_CONNECTORS_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeShowConnectors(value: boolean): void {
  try {
    globalThis.localStorage?.setItem(SHOW_CONNECTORS_KEY, value ? "1" : "0");
  } catch {
    // 存不进去就只在本次会话里生效（见文件头）。
  }
}
