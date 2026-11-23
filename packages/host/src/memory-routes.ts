import { Hono } from "hono";
import {
  AgentMemory,
  MemoryVersions,
  RestoreMemoryInput,
  SaveMemoryInput,
  makeProblem,
  type MemoryCategory,
} from "@hibot/protocol";
import type { MemoryService } from "@hibot/store";
import type { AgentsRepo, MemoryHandle } from "./ports.js";

/**
 * 长期记忆的 HTTP 面（《10-架构/03》§5）。
 *
 * 四条都挂在 `/v1/agents/:id/memory` 下面。**必须注册在鉴权中间件之后**——
 * 记忆文件里有用户的私人事实（客户名字、项目约定、他纠正过你什么），
 * 而宿主只监听 127.0.0.1 不构成防护：同机任何程序都能读走。
 * 这条教训在群聊摘要那里已经吃过一次（无令牌拿到 200）。
 */

const API_PREFIX = "/v1";

/** 找不到 Bot 就 404——不能给一个已经不存在的 Bot 建记忆文件（会留下孤儿） */
const notFound = (id: string): ReturnType<typeof makeProblem> =>
  makeProblem("NOT_FOUND", { detail: `找不到这个 Bot：${id}` });

/** 把一个 Bot 的记忆绑成工具看得到的形状（工具不知道自己是"谁的记忆"）。 */
export function bindMemory(memory: MemoryService, agentId: string): MemoryHandle {
  return {
    append(input) {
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

  const snapshot = (agentId: string): ReturnType<MemoryService["read"]> & { historyCount: number } => {
    const store = memory.read(agentId);
    return { ...store, historyCount: memory.versions(agentId).length };
  };

  app.get(`${API_PREFIX}/agents/:id/memory`, (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    const store = snapshot(id);
    return c.json(
      AgentMemory.parse({
        agentId: id,
        path: store.path,
        markdown: store.markdown,
        entries: store.entries,
        historyCount: store.historyCount,
      }),
    );
  });

  app.put(`${API_PREFIX}/agents/:id/memory`, async (c) => {
    const id = c.req.param("id");
    if (!agentExists(id)) return c.json(notFound(id), 404);
    const parsed = SaveMemoryInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: "记忆内容格式不对" }), 400);
    }
    memory.writeMarkdown(id, parsed.data.markdown);
    const store = snapshot(id);
    return c.json(
      AgentMemory.parse({
        agentId: id,
        path: store.path,
        markdown: store.markdown,
        entries: store.entries,
        historyCount: store.historyCount,
      }),
    );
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
    const store = snapshot(id);
    return c.json(
      AgentMemory.parse({
        agentId: id,
        path: store.path,
        markdown: store.markdown,
        entries: store.entries,
        historyCount: store.historyCount,
      }),
    );
  });

  return app;
}
