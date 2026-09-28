/** 09c §6.4：导入面板的默认开合。用户手动开合写进 IMPORT_OPEN_KEY；自动展开 / 收起不写。 */
export const IMPORT_OPEN_KEY = "jianti.upload.importOpen";

export function resolveImportOpen({ stored, hasAnything, loading }: { stored: string | null; hasAnything: boolean; loading: boolean }): boolean {
  if (!loading && !hasAnything) return true;
  return stored !== "closed";
}
