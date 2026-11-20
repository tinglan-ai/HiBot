import { describe, expect, it } from "vitest";

/**
 * 「没能读到这段对话」什么时候算数。
 *
 * App 是整棵界面树的根（真实网络客户端、SSE 订阅、几十个 state），没有 DOM 就没法把它
 * 渲染到"刚点完新建对话、历史拉取恰好失败"那一刻；但"这条错误算不算当前这段对话的"
 * 本身是一个纯判断，抽成 chatLoadErrorFor 之后可以直接钉住——
 * 这一支以前一条单测都没有，只有 e2e/four-states.spec.ts 从行为上撞到过（撞法还不稳定）。
 *
 * 为什么先造 window / document 再 import：App.tsx 模块顶层就要读 window.hibot 取窗口编号，
 * 被它间接引入的 lib/motion.ts 在加载时还会碰 document。node 里两样都没有，
 * 这里只补"加载扫过的最小桥面"，不为单测引 jsdom。
 */
const globals = globalThis as unknown as { window?: unknown; document?: unknown };
globals.window = {
  hibot: { origin: "http://127.0.0.1:1", token: "test-token", platform: "win32" },
  addEventListener(): void {},
  removeEventListener(): void {},
};
globals.document = {
  documentElement: { setAttribute(): void {}, removeAttribute(): void {} },
};

const { chatLoadErrorFor } = await import("./App.js");

describe("chatLoadErrorFor", () => {
  it("没有当前会话时不给「没能读到这段对话」：那段对话不是现在这段，也没有可重读的对象", () => {
    // 就是这条以前漏掉的：会话被摘掉后，上一条错误会变成一个没有出口的红条
    expect(chatLoadErrorFor(null, "HTTP 500")).toBeNull();
  });

  it("有会话时原样给出来：错误态与「重试」成对出现，点是真重读", () => {
    expect(chatLoadErrorFor("s-1", "HTTP 500")).toBe("HTTP 500");
  });

  it("没读失败过就什么都不给", () => {
    expect(chatLoadErrorFor("s-1", null)).toBeNull();
    expect(chatLoadErrorFor(null, null)).toBeNull();
  });
});
