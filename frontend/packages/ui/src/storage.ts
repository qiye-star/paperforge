/**
 * 本机偏好的读写（09c 全局约束）。隐私模式、禁用站点数据、预览环境里 localStorage 可能为空或直接抛错：
 * 读失败当作没存过，写失败只在本次会话生效，都不向上抛。
 */
export function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 写不进去就算了：偏好只在本次会话里生效。
  }
}
