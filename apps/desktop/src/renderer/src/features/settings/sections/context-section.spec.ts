import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContextSettings, HibotClient } from "../../../lib/client.js";
import { ContextSection, validateArtifactRetentionDays } from "./context-section.js";

// as: 静态渲染测默认结构，不会触发 client 调用
const noopClient = {} as unknown as HibotClient;

describe("ContextSection 任务产物保留期", () => {
  it("默认渲染 30 天与「只标记过期记录，不删除磁盘文件」提示", () => {
    const html = renderToStaticMarkup(createElement(ContextSection, { client: noopClient }));
    expect(html).toContain('data-testid="artifact-retention-days"');
    expect(html).toContain('value="30"');
    expect(html).toContain("只标记过期记录，不删除磁盘文件");
    expect(html).toContain('data-testid="artifact-retention-save"');
  });

  it("保留期校验：1–3650 整数合法，非整数/<1/>3650/空白非法", () => {
    expect(validateArtifactRetentionDays("1")).toEqual({ valid: true, value: 1, error: null });
    expect(validateArtifactRetentionDays("30")).toEqual({ valid: true, value: 30, error: null });
    expect(validateArtifactRetentionDays("3650")).toEqual({ valid: true, value: 3650, error: null });
    expect(validateArtifactRetentionDays("0").valid).toBe(false);
    expect(validateArtifactRetentionDays("-5").valid).toBe(false);
    expect(validateArtifactRetentionDays("3651").valid).toBe(false);
    expect(validateArtifactRetentionDays("7.5").valid).toBe(false);
    expect(validateArtifactRetentionDays("abc").valid).toBe(false);
    expect(validateArtifactRetentionDays("").valid).toBe(false);
  });

  it("非法输入禁用保存并提示原因，合法保存写入并支持刷新保持", async () => {
    const states: unknown[] = [];
    const effects: Array<() => void> = [];
    let cursor = 0;

    vi.resetModules();
    vi.doMock("react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("react")>();
      return {
        ...actual,
        useState: <T>(initial: T | (() => T)) => {
          const index = cursor++;
          if (!(index in states)) {
            // as: 测试 hook 桩模拟 React useState 函数式初始化
            states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
          }
          const setState = (next: T | ((prev: T) => T)) => {
            // as: 测试 hook 桩模拟 React useState 函数式更新
            states[index] = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next;
          };
          return [states[index], setState];
        },
        useEffect: (fn: () => void) => {
          effects.push(fn);
        },
      };
    });

    try {
      const { ContextSection: LoadedContextSection } = await import("./context-section.js");
      let persisted: ContextSettings = { compactionEnabled: true, artifactRetentionDays: 30 };
      const mockClient = {
        getContextSettings: vi.fn(async () => ({ ...persisted })),
        setContextSettings: vi.fn(async (input: Partial<ContextSettings>) => {
          persisted = { ...persisted, ...input };
          return { ...persisted };
        }),
        // as: 测试桩仅实现 ContextSection 用到的两个方法
      } as unknown as HibotClient;

      const renderTree = () => {
        cursor = 0;
        effects.length = 0;
        return LoadedContextSection({ client: mockClient });
      };

      const findByTestId = (node: unknown, testId: string): Record<string, unknown> | null => {
        if (node === null || node === undefined || typeof node !== "object") return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findByTestId(child, testId);
            if (hit !== null) return hit;
          }
          return null;
        }
        if ("props" in node && typeof node.props === "object" && node.props !== null) {
          // as: ReactElement.props 在运行时为键值对象
          const props = node.props as Record<string, unknown>;
          if (props["data-testid"] === testId) return props;
          return findByTestId(props["children"], testId);
        }
        return null;
      };

      // 初次加载读取默认 30 天
      renderTree();
      for (const effect of effects) effect();
      await new Promise((resolve) => setTimeout(resolve, 0));
      let tree = renderTree();
      expect(findByTestId(tree, "artifact-retention-days")?.["value"]).toBe("30");

      // 非法输入：0、3651、小数均禁用保存并显示错误
      const inputProps = findByTestId(tree, "artifact-retention-days");
      const change = inputProps?.["onChange"];
      if (typeof change !== "function") throw new Error("missing onChange");

      change({ target: { value: "0" } });
      tree = renderTree();
      expect(findByTestId(tree, "artifact-retention-save")?.["disabled"]).toBe(true);
      expect(findByTestId(tree, "artifact-retention-error")).not.toBeNull();

      change({ target: { value: "3651" } });
      tree = renderTree();
      expect(findByTestId(tree, "artifact-retention-save")?.["disabled"]).toBe(true);

      // 合法输入 7 天并保存
      change({ target: { value: "7" } });
      tree = renderTree();
      expect(findByTestId(tree, "artifact-retention-save")?.["disabled"]).toBe(false);
      const saveClick = findByTestId(tree, "artifact-retention-save")?.["onClick"];
      if (typeof saveClick !== "function") throw new Error("missing onClick");
      await saveClick();

      expect(mockClient.setContextSettings).toHaveBeenCalledWith({ artifactRetentionDays: 7 });
      tree = renderTree();
      expect(findByTestId(tree, "artifact-retention-saved")).not.toBeNull();

      // 模拟刷新重新挂载：仍保持 7 天
      states.length = 0;
      renderTree();
      for (const effect of effects) effect();
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = renderTree();
      expect(findByTestId(tree, "artifact-retention-days")?.["value"]).toBe("7");
    } finally {
      vi.doUnmock("react");
      vi.resetModules();
    }
  });
});
