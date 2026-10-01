/**
 * 新密码规则——与后端 `jianti_api/password_schemas.py` 逐条对应：**6～64 位，不含空白字符**，不限字符种类。
 * 纯函数，返回 `null` 表示通过，否则是可直接展示的中文原因。后端仍会再校验一遍，这里只是让用户少走一趟请求。
 */
export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_MAX_LENGTH = 64;

export function validateNewPassword(password: string): string | null {
  if (password.length === 0) return "请输入新密码";
  if (/\s/.test(password)) return "密码不能包含空格";
  if (password.length < PASSWORD_MIN_LENGTH) return `密码至少 ${PASSWORD_MIN_LENGTH} 位`;
  if (password.length > PASSWORD_MAX_LENGTH) return `密码最多 ${PASSWORD_MAX_LENGTH} 位`;
  return null;
}

/** 新密码 + 确认密码（两次输入必须一致）。 */
export function validatePasswordPair(password: string, confirm: string): string | null {
  const rule = validateNewPassword(password);
  if (rule) return rule;
  if (confirm.length === 0) return "请再输入一次新密码";
  if (password !== confirm) return "两次输入的密码不一致";
  return null;
}
