import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalCard, type ApprovalWithAuthor } from "./approval-card.js";

/**
 * 组件测试环境没有 DOM（不引 jsdom 这类新依赖），所以用服务端渲染验证结构；
 * 复制按钮真正调用 navigator.clipboard 的行为由 lib/clipboard.spec.ts 覆盖。
 */
const base: ApprovalWithAuthor = {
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

const render = (approval: ApprovalWithAuthor): string =>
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
    // 递归删除不提供"总是允许"和"本任务内允许"
    expect(html).not.toContain('data-testid="approval-always"');
    expect(html).not.toContain('data-testid="approval-task"');
  });

  it("审批中心待办用 embedded 前缀：选择器保持 pending-*", () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalCard, {
        approval: { ...base, status: "suspended", grantScope: "exact_args" },
        onDecide: () => undefined,
        testIdPrefix: "pending",
        embedded: true,
      }),
    );
    expect(html).toContain('data-testid="pending-card"');
    expect(html).toContain('data-testid="pending-suspended"');
    expect(html).toContain('data-testid="pending-target"');
    expect(html).toContain('data-testid="pending-task"');
    expect(html).toContain("approval--embedded");
  });

  it("显示发起人：带了 agentName 才有那一行，没带不编造", () => {
    const html = render({ ...base, agentName: "小周" });
    expect(html).toContain('data-testid="approval-author"');
    expect(html).toContain("由「小周」发起");

    // 老数据 / Bot 已删时宿主给 null：整行不出现，别写「未知 Bot」占地方
    expect(render({ ...base, agentName: null })).not.toContain("发起");
    expect(render(base)).not.toContain("发起");
  });

  it("续跑失败原因显示在卡片上", () => {
    const html = render({ ...base, status: "approved_once", resumeError: "网关没了，操作尚未执行" });
    expect(html).toContain("上次续跑失败：网关没了，操作尚未执行");
  });

  it("三档视觉：高风险带 approval--high，挂起带 approval--suspended，普通两者都没有", () => {
    const high = render(base);
    expect(high).toContain("approval approval--high");
    expect(high).toContain('data-testid="approval-high-risk"');

    // 普通的（不删东西、不碰密钥）只该是中性边框：多一条红条就是在吓人
    const normal = render({ ...base, highRisk: false, grantScope: "exact_args" });
    expect(normal).not.toContain("approval--high");
    expect(normal).not.toContain("approval--suspended");
    expect(normal).not.toContain('data-testid="approval-high-risk"');

    expect(render({ ...base, status: "suspended" })).toContain("approval--suspended");
  });

  it("revoked 的卡没有审批按钮：它已经是终态，再点只会 409", () => {
    const html = render({ ...base, status: "revoked" });
    expect(html).not.toContain('data-testid="approval-once"');
    expect(html).not.toContain('data-testid="approval-deny"');
    expect(html).not.toContain('data-testid="approval-task"');
    expect(html).not.toContain('data-testid="approval-always"');
  });

  it("后台回合快过期时提醒「今晚不处理它会失效」；交互回合与还早着的不打扰", () => {
    const halfHourLeft = Date.now() + 30 * 60 * 1000;
    const soon = render({ ...base, background: true, expiresAt: halfHourLeft });
    expect(soon).toContain('data-testid="approval-expiring"');
    expect(soon).toContain("今晚不处理它会失效");

    // 交互回合的 1 小时本来就在眼前，再提醒就是噪声
    expect(render({ ...base, background: false, expiresAt: halfHourLeft })).not.toContain("今晚不处理它会失效");
    // 后台回合但还剩 11 小时：还没到该催的时候
    expect(render({ ...base, background: true, expiresAt: Date.now() + 11 * 60 * 60 * 1000 })).not.toContain(
      "今晚不处理它会失效",
    );
  });

  it("按钮分四档：主操作实心、记住与本任务内描边（在总是允许与允许这一次之间）、拒绝是文字危险按钮", () => {
    const html = render({ ...base, highRisk: false, grantScope: "exact_args" });
    expect(html).toContain('class="btn btn--text btn--danger" data-testid="approval-deny"');
    expect(html).toContain('class="btn btn--ghost" data-testid="approval-always"');
    expect(html).toContain('class="btn btn--ghost" data-testid="approval-task"');
    expect(html).toContain("本任务内允许");
    expect(html).toContain("任务结束后失效");
    expect(html).toContain('class="btn" data-testid="approval-once"');
    const alwaysIdx = html.indexOf('data-testid="approval-always"');
    const taskIdx = html.indexOf('data-testid="approval-task"');
    const onceIdx = html.indexOf('data-testid="approval-once"');
    expect(alwaysIdx).toBeGreaterThan(-1);
    expect(taskIdx).toBeGreaterThan(alwaysIdx);
    expect(onceIdx).toBeGreaterThan(taskIdx);
  });
});
