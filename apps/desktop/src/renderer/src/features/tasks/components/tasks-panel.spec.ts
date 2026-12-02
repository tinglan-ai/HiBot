import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskArtifact } from "@hibot/protocol";
import { describe, expect, it, vi } from "vitest";
import { TaskArtifactsList } from "./tasks-panel.js";

function makeArtifact(overrides: Partial<TaskArtifact> = {}): TaskArtifact {
  return {
    id: "art-1",
    taskId: "task-1",
    path: "C:\\work\\out.txt",
    bytes: 512,
    createdAt: 1_750_000_000_000,
    messageId: "m-1",
    expiresAt: 1_752_592_000_000,
    retained: false,
    deletedAt: null,
    ...overrides,
  };
}

describe("TaskArtifactsList", () => {
  it("过期产物显示「已过期」且不计入现存产物数量", () => {
    const html = renderToStaticMarkup(
      createElement(TaskArtifactsList, {
        artifacts: [
          makeArtifact({ id: "art-live", path: "C:\\work\\live.txt", deletedAt: null }),
          makeArtifact({ id: "art-expired", path: "C:\\work\\old.txt", deletedAt: 1_752_600_000_000 }),
        ],
        stepsState: "ok",
        onCopy: () => undefined,
        onRetain: () => undefined,
      }),
    );
    expect(html).toContain("产物（1）");
    expect(html).toContain('data-testid="artifact-expired">已过期</span>');
    expect(html).toContain('data-testid="artifact-retain"');
    expect(html).toContain("保留这个产物");
  });

  it("未保留产物点击保留按钮触发回调，已保留产物显示禁用态「已保留」", () => {
    const onRetain = vi.fn();
    const tree = TaskArtifactsList({
      artifacts: [makeArtifact({ id: "art-1", retained: false })],
      stepsState: "ok",
      onCopy: () => undefined,
      onRetain,
    });
    const findRetain = (node: unknown): ((() => void) | undefined) => {
      if (node === null || node === undefined || typeof node !== "object") return undefined;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findRetain(child);
          if (hit !== undefined) return hit;
        }
        return undefined;
      }
      if ("props" in node && typeof node.props === "object" && node.props !== null) {
        const props = node.props;
        if ("data-testid" in props && props["data-testid"] === "artifact-retain" && "onClick" in props) {
          const click = props.onClick;
          return typeof click === "function" ? () => { click(); } : undefined;
        }
        if ("children" in props) return findRetain(props.children);
      }
      return undefined;
    };

    const clickRetain = findRetain(tree);
    expect(clickRetain).toBeDefined();
    clickRetain?.();
    expect(onRetain).toHaveBeenCalledWith("art-1");

    const retainedHtml = renderToStaticMarkup(
      createElement(TaskArtifactsList, {
        artifacts: [makeArtifact({ id: "art-1", retained: true })],
        stepsState: "ok",
        onCopy: () => undefined,
        onRetain: () => undefined,
      }),
    );
    expect(retainedHtml).toContain('data-testid="artifact-retained"');
    expect(retainedHtml).toContain("已保留");
    expect(retainedHtml).toContain("disabled");
    expect(retainedHtml).not.toContain('data-testid="artifact-retain"');
  });
});
