/** 错误统一给用户看 message；String(error) 会吐出 "[object Object]"，那种提示等于没给 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 错误条上的"简短原因"。
 *
 * 网关报错经常是整段 HTML 或带换行的堆栈；直接塞进错误条会把输入框挤到屏幕外，
 * 而用户真正需要读的往往只是第一行。按码点截断，避免把 emoji 切成半个。
 */
export function briefError(text: string, maxChars = 160): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? "";
  const flat = firstLine === "" ? text.trim() : firstLine;
  const chars = Array.from(flat);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : flat;
}
