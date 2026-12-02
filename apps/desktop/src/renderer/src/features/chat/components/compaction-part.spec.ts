import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CompactionPayload } from "@hibot/protocol";
import { describe, expect, it, vi } from "vitest";
import type { HibotClient } from "../../../lib/client.js";
import { CompactionPart, validateCompactionSummary } from "./compaction-part.js";

describe("CompactionPart", () => {
  it("renders the collapsed count and a copyable summary fallback", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({ foldedCount: 48, summary: "第一轮说过的事" }),
    }));
    expect(html).toContain("更早的 48 条已折叠");
    expect(html).toContain("第一轮说过的事");
    expect(html).toContain("复制");
    expect(html).toContain("原始消息尚未随压缩记录提供");
  });

  // 宿主 buildOriginalPayload 写的是 { id, text }[]：这条钉住真实契约，
  // 别再让"只认字符串数组"的假设混过去（E7 真进程验收就是在这里红的）。
  it("renders original messages in the host payload shape", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({
        foldedCount: 2,
        summary: "摘要",
        original: [{ id: "m1", text: "第一轮" }, { id: "m2", text: "第二轮" }],
        originalTruncated: false,
        originalRedacted: false,
      }),
    }));
    expect(html).toContain("第一轮");
    expect(html).toContain("第二轮");
  });

  // 早期形态是纯文本数组：老库里的 part 还得能看
  it("still renders a legacy string array of originals", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({ foldedCount: 2, summary: "摘要", original: ["第一轮", "第二轮"] }),
    }));
    expect(html).toContain("第一轮");
    expect(html).toContain("第二轮");
  });

  it("degrades malformed content to readable plain text", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, { content: "旧摘要" }));
    expect(html).toContain("旧摘要");
    expect(html).toContain("更早的 0 条已折叠");
  });

  it("renders edited, superseded, and level > 1 badges", () => {
    const html = renderToStaticMarkup(createElement(CompactionPart, {
      content: JSON.stringify({
        foldedCount: 12,
        summary: "二次合并摘要",
        level: 2,
        coversFromSeq: 1,
        coversToSeq: 24,
        superseded: true,
        edited: true,
        editedAt: 1700000000000,
      }),
    }));
    expect(html).toContain('data-testid="compaction-level">L2</span>');
    expect(html).toContain('data-testid="compaction-superseded">已并入</span>');
    expect(html).toContain('data-testid="compaction-edited">已编辑</span>');
  });

  it("hides edit button while streaming and shows it when ready", () => {
    const client = {} as unknown as HibotClient;
    const content = JSON.stringify({ foldedCount: 4, summary: "摘要" });
    const streamingHtml = renderToStaticMarkup(createElement(CompactionPart, {
      content,
      sessionId: "s1",
      partId: "p1",
      streaming: true,
      client,
    }));
    expect(streamingHtml).not.toContain('data-testid="compaction-edit"');

    const readyHtml = renderToStaticMarkup(createElement(CompactionPart, {
      content,
      sessionId: "s1",
      partId: "p1",
      streaming: false,
      client,
    }));
    expect(readyHtml).toContain('data-testid="compaction-edit"');
  });

  it("validates empty/whitespace and >8192 UTF-8 bytes", () => {
    expect(validateCompactionSummary("").valid).toBe(false);
    expect(validateCompactionSummary("   \n\t ").valid).toBe(false);
    expect(validateCompactionSummary("a".repeat(8193)).valid).toBe(false);
    expect(validateCompactionSummary("中".repeat(2731)).valid).toBe(false);
    expect(validateCompactionSummary("有效摘要").valid).toBe(true);
  });

  it("supports edit -> cancel, validation disable, error retention, and save update", async () => {
    const states: unknown[] = [];
    let cursor = 0;
    vi.resetModules();
    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return {
        ...actual,
        useRef: <T>(initial: T) => ({ current: initial }),
        useState: <T>(initial: T | (() => T)) => {
          const index = cursor++;
          if (!(index in states)) {
            states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
          }
          const setState = (next: T | ((prev: T) => T)) => {
            states[index] = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next;
          };
          return [states[index], setState];
        },
      };
    });

    try {
      const { CompactionPart: InteractiveCompactionPart } = await import("./compaction-part.js");
      let shouldFail = false;
      const onUpdated = vi.fn();
      const mockClient = {
        updateCompactionSummary: vi.fn(async (_sid: string, _pid: string, summary: string): Promise<CompactionPayload> => {
          if (shouldFail) throw new Error("保存冲突");
          return {
            summary,
            foldedCount: 6,
            level: 1,
            coversFromSeq: 1,
            coversToSeq: 10,
            edited: true,
            editedAt: 1700000000000,
          };
        }),
      } as unknown as HibotClient;

      const renderTree = () => {
        cursor = 0;
        return InteractiveCompactionPart({
          content: JSON.stringify({ foldedCount: 6, summary: "初始摘要", level: 1, coversFromSeq: 1, coversToSeq: 10 }),
          sessionId: "s1",
          partId: "p1",
          streaming: false,
          client: mockClient,
          onUpdated,
        });
      };

      const findByTestId = (node: unknown, testId: string): { props: Record<string, unknown> } | null => {
        if (node === null || node === undefined || typeof node !== "object") return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findByTestId(child, testId);
            if (hit !== null) return hit;
          }
          return null;
        }
        const element = node as { props?: Record<string, unknown> };
        if (element.props?.["data-testid"] === testId) return { props: element.props };
        return findByTestId(element.props?.["children"], testId);
      };

      const requireByTestId = (node: unknown, testId: string): Record<string, unknown> => {
        const hit = findByTestId(node, testId);
        if (hit === null) throw new Error(`missing testId: ${testId}`);
        return hit.props;
      };

      // 1. 点编辑打开 textarea，再点取消关闭
      let tree = renderTree();
      (requireByTestId(tree, "compaction-edit")["onClick"] as () => void)();
      tree = renderTree();
      expect(requireByTestId(tree, "compaction-editor")["value"]).toBe("初始摘要");
      (requireByTestId(tree, "compaction-cancel")["onClick"] as () => void)();
      tree = renderTree();
      expect(findByTestId(tree, "compaction-editor")).toBeNull();

      // 2. 再次点编辑，输入空白与超长文本时保存按钮禁用
      (requireByTestId(tree, "compaction-edit")["onClick"] as () => void)();
      tree = renderTree();
      (requireByTestId(tree, "compaction-editor")["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "   " } });
      tree = renderTree();
      expect(requireByTestId(tree, "compaction-save")["disabled"]).toBe(true);
      expect(renderToStaticMarkup(tree)).toContain('data-testid="compaction-validation-error"');

      (requireByTestId(tree, "compaction-editor")["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "a".repeat(8193) } });
      tree = renderTree();
      expect(requireByTestId(tree, "compaction-save")["disabled"]).toBe(true);

      // 3. 保存失败时不丢输入且显示错误
      (requireByTestId(tree, "compaction-editor")["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "用户修改后的摘要" } });
      tree = renderTree();
      shouldFail = true;
      await (requireByTestId(tree, "compaction-save")["onClick"] as () => Promise<void>)();
      tree = renderTree();
      expect(requireByTestId(tree, "compaction-editor")["value"]).toBe("用户修改后的摘要");
      expect(renderToStaticMarkup(tree)).toContain("保存冲突");

      // 4. 保存成功更新预览、正文、显示「已编辑」并回调
      shouldFail = false;
      await (requireByTestId(tree, "compaction-save")["onClick"] as () => Promise<void>)();
      tree = renderTree();
      const finalHtml = renderToStaticMarkup(tree);
      expect(finalHtml).toContain("用户修改后的摘要");
      expect(finalHtml).toContain('data-testid="compaction-edited">已编辑</span>');
      expect(onUpdated).toHaveBeenCalledWith("p1", expect.stringContaining("用户修改后的摘要"));
    } finally {
      vi.doUnmock("react");
      vi.resetModules();
    }
  });
});
