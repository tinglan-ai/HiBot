import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentMemory, MemoryEntry } from "@hibot/protocol";
import { MemoryPanelView, RestoreConfirm, saveText, type MemoryLoad } from "./memory-panel.js";

/**
 * 「记忆」面板的四种状态与两条危险文案。
 *
 * 环境没有 DOM（不引 jsdom，与 feedback.spec.ts 同一条路），所以用 renderToStaticMarkup
 * 拿 HTML 字符串断言结构；取数在 MemoryPanel 那一层，视图是纯 props，四态才验得动。
 */

function entry(content: string, patch: Partial<MemoryEntry> = {}): MemoryEntry {
  // 时间取"现在"：相对时间就会稳定地写成「刚刚」，不随机器时钟漂
  const now = Date.now();
  return { content, category: "fact", pinned: false, createdAt: now, updatedAt: now, ...patch };
}

function memoryOf(entries: MemoryEntry[]): AgentMemory {
  return {
    agentId: "agent-1",
    path: "C:/Users/me/AppData/Roaming/hibot/agents/agent-1/MEMORY.md",
    markdown: "- 我用 Windows\n",
    entries,
    historyCount: 1,
  };
}

const noop = (): void => undefined;

function render(load: MemoryLoad): string {
  return renderToStaticMarkup(
    createElement(MemoryPanelView, {
      agentName: "小七",
      load,
      versions: null,
      versionsError: null,
      retrying: false,
      onRetryEntries: noop,
      onRetryVersions: noop,
      onSave: async () => undefined,
      onRestore: async () => undefined,
      onDeleteEntry: async () => undefined,
      onClose: noop,
    }),
  );
}

/** 拉出回滚确认块的样子。dirty 决定多不多那句"改动会丢" */
function renderConfirm(dirty: boolean): string {
  return renderToStaticMarkup(
    createElement(RestoreConfirm, {
      dirty,
      busy: false,
      error: null,
      onCancel: noop,
      onConfirm: noop,
    }),
  );
}

/** HTML 里某个 testid 出现几次 */
function count(html: string, testId: string): number {
  return (html.match(new RegExp(`data-testid="${testId}"`, "g")) ?? []).length;
}

describe("MemoryPanelView 的四种状态", () => {
  it("真的没有记忆：教一句「让它记住点什么」，并说清文件存哪儿", () => {
    const html = render({ kind: "ready", memory: memoryOf([]) });
    expect(count(html, "memory-empty")).toBe(1);
    expect(html).toContain("记住我用 Windows");
    // 空态也得给路径：记忆是一个文件，用户能自己去写
    expect(count(html, "memory-path")).toBe(1);
    expect(html).toContain('data-testid="memory-copy-path"');
    expect(count(html, "memory-entry")).toBe(0);
  });

  it("读失败：说没读到 + 原因 + 重试，一个字都不许提「还没有记忆」", () => {
    const html = render({ kind: "error", detail: "HTTP 500：记忆文件读不了" });
    expect(count(html, "memory-error")).toBe(1);
    expect(count(html, "memory-retry")).toBe(1);
    expect(html).toContain("没能读到这份记忆");
    expect(html).toContain("HTTP 500：记忆文件读不了");
    // 失败装成空的，就是这个面板最坏的 bug
    expect(count(html, "memory-empty")).toBe(0);
    expect(html).not.toContain("还没有记忆");
  });

  it("还在读：只画骨架，不先画空态也不先画错误", () => {
    const html = render({ kind: "loading" });
    expect(count(html, "memory-skeleton")).toBe(1);
    expect(count(html, "memory-empty")).toBe(0);
    expect(count(html, "memory-error")).toBe(0);
  });

  it("有内容：N 条就画 N 条，每条带中文分类与相对时间", () => {
    const html = render({
      kind: "ready",
      memory: memoryOf([
        entry("我用 Windows", { category: "preference", pinned: true }),
        entry("项目叫 HiBot", { category: "project" }),
        entry("别在周末打扰我", { category: "preference" }),
      ]),
    });
    expect(count(html, "memory-entry")).toBe(3);
    expect(html).toContain("我用 Windows");
    expect(html).toContain("偏好");
    expect(html).toContain("项目");
    expect(html).toContain("刚刚");
    expect(count(html, "memory-empty")).toBe(0);
  });

  it("重要星标只落在 pinned 的那一条上", () => {
    const html = render({
      kind: "ready",
      memory: memoryOf([
        entry("我用 Windows", { pinned: true }),
        entry("项目叫 HiBot"),
        entry("别在周末打扰我"),
      ]),
    });
    expect((html.match(/★/g) ?? []).length).toBe(1);
    // 星标要能被读屏念出来，否则视觉上只是一个装饰符号
    expect(html).toContain('aria-label="重要"');
  });

  it("冲突的那几条挂胶囊，其它条不挂：两条都留着，等用户拍板（§5.4）", () => {
    const html = render({
      kind: "ready",
      memory: memoryOf([
        entry("我用 Windows 11", { conflicting: true }),
        entry("我用 Windows 10", { conflicting: true }),
        entry("项目叫 HiBot"),
      ]),
    });
    // 胶囊是加在条目**里面**的标记，条目本身的 testid 与条数不变
    expect(count(html, "memory-entry")).toBe(3);
    expect(count(html, "memory-entry-conflict")).toBe(2);
    expect(html).toContain("可能和另一条冲突");
  });

  it("疑似密钥的那条标红并给删除入口，其它条不标（宿主只标不删）", () => {
    const html = render({
      kind: "ready",
      memory: memoryOf([
        entry("网关的 key 是 sk-e2edummykeydonotuse0123456789012345", { secret: true }),
        entry("我用 Windows"),
      ]),
    });
    expect(count(html, "memory-entry")).toBe(2);
    expect(count(html, "memory-entry-secret")).toBe(1);
    expect(count(html, "memory-delete-entry")).toBe(1);
    // 红底只落在命中那一行
    expect((html.match(/memory-entry--secret/g) ?? []).length).toBe(1);
    expect(html).toContain("疑似密钥");
    expect(html).toContain("删掉这条");
  });

  it("没有冲突标记时一个胶囊都不画：别把好好的记忆标得满屏黄", () => {
    const html = render({ kind: "ready", memory: memoryOf([entry("我用 Windows")]) });
    expect(count(html, "memory-entry-conflict")).toBe(0);
    expect(html).not.toContain("可能和另一条冲突");
  });
});

describe("MemoryPanelView 的外壳", () => {
  it("是 dialog、有 aria-labelledby，三个页签与关闭按钮都在", () => {
    const html = render({ kind: "ready", memory: memoryOf([entry("我用 Windows")]) });
    expect(count(html, "memory-panel")).toBe(1);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-labelledby="memory-title"');
    expect(html).toContain('id="memory-title"');
    for (const testId of [
      "memory-tab-entries",
      "memory-tab-edit",
      "memory-tab-history",
      "memory-close",
    ]) {
      expect(count(html, testId)).toBe(1);
    }
    // 默认落在「记忆」页签
    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="memory-tab-entries"/);
  });
});

describe("RestoreConfirm", () => {
  it("先把「会覆盖、但留了快照」说清楚，再给两个按钮", () => {
    const html = renderConfirm(false);
    expect(html).toContain("会用这一版覆盖当前内容，当前内容也会留一份快照");
    expect(count(html, "memory-restore-confirm")).toBe(1);
    expect(count(html, "memory-restore-cancel")).toBe(1);
    // 没有未保存的改动时别吓唬人
    expect(html).not.toContain("丢掉");
  });

  it("编辑框里还有没保存的改动时，额外说一句它会丢", () => {
    expect(renderConfirm(true)).toContain("编辑框里还没保存的改动会丢掉");
  });
});

describe("saveText", () => {
  it("保存成功那句话要说清快照留了：回滚的前提是用户知道有快照", () => {
    expect(saveText({ kind: "saved" }, false)).toBe("已保存 · 留了一份历史快照");
  });

  it("失败带原因、保存中只说在存、改了还没存要明说", () => {
    expect(saveText({ kind: "error", detail: "HTTP 409" }, false)).toContain("HTTP 409");
    expect(saveText({ kind: "saving" }, true)).toBe("保存中…");
    expect(saveText({ kind: "idle" }, true)).toBe("改动还没保存");
    expect(saveText({ kind: "idle" }, false)).toBe("");
  });
});

describe("MemoryPanelView 记忆搜索", () => {
  const readyLoad: MemoryLoad = {
    kind: "ready",
    memory: memoryOf([entry("我用 Windows"), entry("喜欢深色模式")]),
  };

  it("有命中时只显示搜索命中的条目，清空后恢复完整列表", () => {
    const hitHtml = renderToStaticMarkup(
      createElement(MemoryPanelView, {
        agentName: "小七",
        load: readyLoad,
        versions: null,
        versionsError: null,
        retrying: false,
        onRetryEntries: noop,
        onRetryVersions: noop,
        onSave: async () => undefined,
        onRestore: async () => undefined,
        onDeleteEntry: async () => undefined,
        searchQuery: "Windows",
        searchState: { kind: "ready", entries: [{ ...entry("我用 Windows"), score: 0.9 }] },
        onClose: noop,
      }),
    );
    expect(hitHtml).toContain('data-testid="memory-search"');
    expect(count(hitHtml, "memory-entry")).toBe(1);
    expect(hitHtml).toContain("我用 Windows");
    expect(hitHtml).not.toContain("喜欢深色模式");

    const clearedHtml = render(readyLoad);
    expect(count(clearedHtml, "memory-entry")).toBe(2);
  });

  it("无命中时显示「没找到」，不画成空白面板", () => {
    const emptyHitHtml = renderToStaticMarkup(
      createElement(MemoryPanelView, {
        agentName: "小七",
        load: readyLoad,
        versions: null,
        versionsError: null,
        retrying: false,
        onRetryEntries: noop,
        onRetryVersions: noop,
        onSave: async () => undefined,
        onRestore: async () => undefined,
        onDeleteEntry: async () => undefined,
        searchQuery: "不存在的词",
        searchState: { kind: "ready", entries: [] },
        onClose: noop,
      }),
    );
    expect(count(emptyHitHtml, "memory-search-empty")).toBe(1);
    expect(emptyHitHtml).toContain("没找到");
    expect(count(emptyHitHtml, "memory-entry")).toBe(0);
  });
});
