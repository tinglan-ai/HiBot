import { Hono } from "hono";
import {
  AgentMemory,
  MemoryVersions,
  MemorySearchResponse,
  RestoreMemoryInput,
  SaveMemoryInput,
  makeProblem,
  type MemoryCategory,
  type MemoryEntry,
} from "@hibot/protocol";
import type { MemoryService } from "@hibot/store";
import type { AgentsRepo, MemoryHandle } from "./ports.js";
import { scanText } from "./secret-scan.js";
import { fuseRRF } from "./retrieval.js";
import { similarity } from "@hibot/store";

/**
 * 长期记忆的 HTTP 面（《10-架构/03》§5）。
 *
 * 五条都挂在 `/v1/agents/:id/memory` 下面。**必须注册在鉴权中间件之后**——
 * 记忆文件里有用户的私人事实（客户名字、项目约定、他纠正过你什么），
 * 而宿主只监听 127.0.0.1 不构成防护：同机任何程序都能读走。
 * 这条教训在群聊摘要那里已经吃过一次（无令牌拿到 200）。
 */

const API_PREFIX = "/v1";

/** 找不到 Bot 就 404——不能给一个已经不存在的 Bot 建记忆文件（会留下孤儿） */
const notFound = (id: string): ReturnType<typeof makeProblem> =>
  makeProblem("NOT_FOUND", { detail: `找不到这个 Bot：${id}` });

/**
 * 把「像密钥」的条目标出来（A1 的存量清理）。
 *
 * **只标、不删**：记忆是用户的数据，删不删由他在面板上决定。
 * 与 conflicting 同一套做法——读取时现算、不落盘：用户手动删掉那一行之后，
 * 下次打开面板自然就不红了，文件里也不会多出我们自己的语法。
 *
 * 也**故意不做"启动后空闲扫一遍"**：那要么缓存一份会过期的扫描结果，要么让
 * "面板标不标红"取决于宿主启动之后有没有跑到那一步。扫一次内存里的几十条记忆
 * 是微秒级的事，每次读的时候现算最省事，也永远不会和文件正文对不上。
 */
function markSecrets(entries: MemoryEntry[]): MemoryEntry[] {
  return entries.map((entry) => (scanText(entry.content) === null ? entry : { ...entry, secret: true }));
}

/** 把一个 Bot 的记忆绑成工具看得到的形状（工具不知道自己是"谁的记忆"）。 */
export function bindMemory(memory: MemoryService, agentId: string): MemoryHandle {
  return {
    append(input) {
      /**
       * 先过密钥判据，再碰文件。
       *
       * 用户随口一句「我的 key 是 sk-…」，写进 memory.md 之后就会被注入下一轮上下文——
       * 那等于把密钥发给网关。判据与诊断包共用 secret-scan，不各写一套。
       */
      const hit = scanText(input.content);
      if (hit !== null) {
        return {
          blocked: true,
          reason: `这条像密钥（${hit.rule}），没记。要记的话别把完整密钥写进记忆，写成「某个服务的 Key 存在密码库里」这种不带密钥的说法就行。`,
          total: memory.read(agentId).entries.length,
        };
      }
      const result = memory.append(agentId, input);
      return {
        deduped: result.deduped,
        total: result.store.entries.length,
        // 冲突要说给模型听：它不知道"上次记过一条差不多的"，就会把同一个话题记成两件事，
        // 而且永远不会去核对哪个才是现在的
        ...(result.conflictsWith.length === 0 ? {} : { conflictsWith: result.conflictsWith }),
      };
    },
    remove(content) {
      const result = memory.remove(agentId, content);
      return { removed: result.removed, total: result.store.entries.length };
    },
    count: () => memory.read(agentId).entries.length,
    list: () =>
      memory.read(agentId).entries.map((entry) => ({
        content: entry.content,
        category: entry.category as MemoryCategory,
        pinned: entry.pinned,
        updatedAt: entry.updatedAt,
      })),
  };
}

export function createMemoryRoutes(input: { memory: MemoryService; agents: AgentsRepo }): Hono {
  const { memory, agents } = input;
  const app = new Hono();

  const agentExists = (id: string): boolean => agents.getAny(id) !== null;

  /**
   * 读一次记忆并转成对外形状。
   *
   * 冲突标记与密钥标记都在这里现算（不落盘）：读的那一刻的正文说了算，
   * 用户手改了文件，标记下次读就跟着变。
   */
  const snapshot = (agentId: string): AgentMemory => {
    const store = memory.read(agentId);
    return AgentMemory.parse({
      agentId,
      path: store.path,
      markdown: store.markdown,
      entries: markSecrets(store.entries),
      historyCount: memory.versions(agentId).length,
    });
  };

  app.get(`${API_PREFIX}/agents/:id/memory`, (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    return c.json(snapshot(id));
  });

  app.get(`${API_PREFIX}/agents/:id/memory/search`, (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    const q = (c.req.query("q") ?? "").trim();
    if (q === "" || q.length > 200) return c.json(makeProblem("VALIDATION_FAILED", { detail: "搜索词要 1-200 个字。" }), 400);
    const rawLimit = Number(c.req.query("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 20;
    const entries = markSecrets(memory.read(id).entries);
    const keyword = entries.filter((entry) => entry.content.toLocaleLowerCase().includes(q.toLocaleLowerCase())).map((entry) => ({ key: entry.content, entry, score: 1 }));
    const approximate = entries
      .map((entry) => ({ key: entry.content, entry, score: similarity(q, entry.content) }))
      .filter((hit) => hit.score > 0)
      .toSorted((a, b) => b.score - a.score);
    const precise = q.includes('"') || q.includes("“") || q.includes("”");
    const hits = fuseRRF(approximate, keyword, precise ? { wSemantic: 0.2, wKeyword: 0.8 } : {}).slice(0, limit);
    return c.json(MemorySearchResponse.parse({ entries: hits.map((hit) => ({ ...hit.entry, score: hit.score ?? 0 })) }));
  });

  app.put(`${API_PREFIX}/agents/:id/memory`, async (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    const parsed = SaveMemoryInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "记忆内容格式不对" }), 400);
    }
    memory.writeMarkdown(id, parsed.data.markdown);
    return c.json(snapshot(id));
  });

  app.get(`${API_PREFIX}/agents/:id/memory/versions`, (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    return c.json(MemoryVersions.parse({ versions: memory.versions(id) }));
  });

  app.post(`${API_PREFIX}/agents/:id/memory/restore`, async (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    const parsed = RestoreMemoryInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "要指定回滚到哪一版" }), 400);
    }
    try {
      memory.restore(id, parsed.data.stamp);
    } catch (error) {
      // 快照不存在是用户能看懂的事（那一版已经被轮转掉了），不是 500
      return c.json(
        makeProblem("NOT_FOUND", {
          detail: error instanceof Error ? error.message : "这一版快照找不到了",
        }),
        404,
      );
    }
    return c.json(snapshot(id));
  });

  /**
   * 删一条记忆（按正文精确匹配）。
   *
   * 面板里「疑似密钥」旁边的删除入口走这里：宿主自己不替用户删数据，
   * 但用户点了就该真的删掉——store 只删那一行，文件里别的分组标题与备注不动。
   */
  app.delete(`${API_PREFIX}/agents/:id/memory/entry`, (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    const content = c.req.query("content") ?? "";
    if (content.trim() === "") {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "要说清删哪一条。" }), 400);
    }
    if (!memory.remove(id, content).removed) {
      // 已经删掉了 / 正文对不上：都不该当成"删成功"，否则面板会以为那条没了
      return c.json(makeProblem("NOT_FOUND", { detail: "没找到完全一致的那条记忆，可能已经删掉了。" }), 404);
    }
    return c.json(snapshot(id));
  });

  return app;
}
