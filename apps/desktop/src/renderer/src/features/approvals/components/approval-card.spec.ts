import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApprovalView } from "../../../lib/client.js";
import { ApprovalCard } from "./approval-card.js";

/**
 * 组件测试环境没有 DOM（不引 jsdom 这类新依赖），所以用服务端渲染验证结构；
 * 复制按钮真正调用 navigator.clipboard 的行为由 lib/clipboard.spec.ts 覆盖。
 */
const base: ApprovalView = {
  id: "ap-1",
  toolName: "delete_path",
  description: "递归删除：build",
  reason: "这条命令会递归删除，必须确认",
  argsPreview: '{"path":"build"}',
  targetPath: "C:\\work\\build",
  impact: "将删除该路径及其全部内容，无法撤销",
  highRisk: true,
  grantScope: null,
  expiresAt: 999,
};

const render = (approval: ApprovalView): string =>
  renderToStaticMarkup(createElement(ApprovalCard, { approval, onDecide: () => undefined }));

describe("ApprovalCard", () => {
  it("显示影响面、目标绝对路径和复制按钮，高危有文字标记", () => {
    const html = render(base);
    expect(html).toContain('data-testid="approval-impact"');
    expect(html).toContain("将删除该路径及其全部内容，无法撤销");
    expect(html).toContain("高风险");
    expect(html).toContain('data-testid="approval-target"');
    expect(html).toContain("C:\\work\\build");
    expect(html).toContain('data-testid="approval-copy"');
    // 递归删除不提供"总是允许"
    expect(html).not.toContain('data-testid="approval-always"');
  });

  it("审批中心待办用 embedded 前缀：选择器保持 pending-*", () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalCard, {
        approval: { ...base, status: "suspended" },
        onDecide: () => undefined,
        testIdPrefix: "pending",
        embedded: true,
      }),
    );
    expect(html).toContain('data-testid="pending-card"');
    expect(html).toContain('data-testid="pending-suspended"');
    expect(html).toContain('data-testid="pending-target"');
    expect(html).toContain("approval--embedded");
  });

  it("续跑失败原因显示在卡片上", () => {
    const html = render({ ...base, status: "approved_once", resumeError: "网关没了，操作尚未执行" });
    expect(html).toContain("上次续跑失败：网关没了，操作尚未执行");
  });
});
