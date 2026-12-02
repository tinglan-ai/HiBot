import type { AgentMemory, MemoryEntry, MemoryVersion, MemoryVersions } from "@hibot/protocol";

export type MemorySearchEntry = MemoryEntry & { score: number };

/**
 * 记忆的四条接口（读 / 存 / 历史 / 回滚）。
 *
 * 没有塞进 lib/client.ts：那是对所有人开放的共用件，而面板已经把 origin/token 握在手里，
 * 多绕一层只会让"这条路由还在落地"的联调多一个卡点。接线由主线在 App 里做。
 */

function headers(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

/**
 * 宿主回的错误说明。
 *
 * 与 client.ts 里那份同口径：RFC 9457 的 detail 是唯一能直接给用户看的一句话，
 * 直接甩 "HTTP 500" 等于什么都没说。
 */
async function failureDetail(res: Response): Promise<string> {
  const body = await res.text();
  try {
    // as: 只读一个可选字段，读不到就退回原文
    return (JSON.parse(body) as { detail?: string }).detail ?? body;
  } catch {
    return body;
  }
}

async function request<T>(
  origin: string,
  token: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`${origin}${path}`, { ...init, headers: headers(token) });
  if (!res.ok) throw new Error((await failureDetail(res)) || `HTTP ${res.status}`);
  // as: 响应形状由 @hibot/protocol 的 schema 定义，T 是调用方按契约给的
  return (await res.json()) as T;
}

/** 记忆文件是 `<agents>/<id>/MEMORY.md` 那一份；id 走编码，别让它拼出别的路由 */
function memoryPath(agentId: string): string {
  return `/v1/agents/${encodeURIComponent(agentId)}/memory`;
}

export function readMemory(origin: string, token: string, agentId: string): Promise<AgentMemory> {
  return request<AgentMemory>(origin, token, memoryPath(agentId));
}

/** 整份原文写回。宿主在写之前留一份快照，所以这一步顺带产生历史 */
export function saveMemory(
  origin: string,
  token: string,
  agentId: string,
  markdown: string,
): Promise<AgentMemory> {
  return request<AgentMemory>(origin, token, memoryPath(agentId), {
    method: "PUT",
    body: JSON.stringify({ markdown }),
  });
}

export async function readMemoryVersions(
  origin: string,
  token: string,
  agentId: string,
): Promise<MemoryVersion[]> {
  const body = await request<MemoryVersions>(origin, token, `${memoryPath(agentId)}/versions`);
  return body.versions;
}

/**
 * 删掉一条（按正文精确匹配）。
 *
 * 面板只给「疑似密钥」的条目用它：宿主自己不替用户删记忆，但用户点了就该真删掉。
 * 删一条也会先留快照，所以误删还能从「历史」里滚回来。
 */
export function deleteMemoryEntry(
  origin: string,
  token: string,
  agentId: string,
  content: string,
): Promise<AgentMemory> {
  return request<AgentMemory>(
    origin,
    token,
    `${memoryPath(agentId)}/entry?content=${encodeURIComponent(content)}`,
    { method: "DELETE" },
  );
}

export async function searchMemory(
  origin: string,
  token: string,
  agentId: string,
  query: string,
  limit = 20,
): Promise<MemorySearchEntry[]> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const body = await request<{ entries: MemorySearchEntry[] }>(origin, token, `${memoryPath(agentId)}/search?${params.toString()}`);
  return body.entries;
}

/** 回滚本身也留快照，所以滚错了还能滚回来 */
export function restoreMemory(
  origin: string,
  token: string,
  agentId: string,
  stamp: string,
): Promise<AgentMemory> {
  return request<AgentMemory>(origin, token, `${memoryPath(agentId)}/restore`, {
    method: "POST",
    body: JSON.stringify({ stamp }),
  });
}
