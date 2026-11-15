/** 错误统一给用户看 message；String(error) 会吐出 "[object Object]"，那种提示等于没给 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
