/**
 * 从消息里的 attachment 片段原文里挑出「还被引用着的图片 id」。
 *
 * 片段 content 是 JSON：{"kind":"image","url":"/v1/blobs/<64 位 sha256>",…}。
 * 这里**只认这个形状**：
 * - 解析失败 → 忽略这一条（半截 JSON 的片段本来就渲染不出来，它引用的图也不该因此免死）；
 * - url 不是 /v1/blobs/<64hex> → 忽略（将来若有别的附件形态，再单独处理）。
 *
 * 为什么单独一个纯函数：清理图片是**删文件**，判错的代价是用户历史里的图变成裂的。
 * 把它做成纯函数，就能拿一堆畸形输入直接测，不用起宿主。
 */
const BLOB_URL = /^\/v1\/blobs\/([a-f0-9]{64})$/u;

export function referencedBlobIds(contents: readonly string[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const content of contents) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as { kind?: unknown; url?: unknown };
    if (record.kind !== "image" || typeof record.url !== "string") continue;
    const matched = BLOB_URL.exec(record.url);
    if (matched?.[1] !== undefined) ids.add(matched[1]);
  }
  return ids;
}
