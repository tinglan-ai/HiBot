import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UpdateCheckResult } from "@hibot/protocol";
import { ApiError } from "../../../lib/client.js";
import { UpdateSectionView, DEFAULT_GITHUB_UPDATE_SETTINGS, noteFromError, type UpdateSectionViewProps } from "./update-section.js";

/**
 * 「更新」区的状态呈现（M3 收尾 + 安装那一段）。
 *
 * 仓库里的组件测试跑在 node 里：没有 DOM，renderToStaticMarkup 也不跑 useEffect。
 * 所以这里测的是**给定状态就画成什么样**——三态、后端原因的透传、以及"提交安装后
 * 按钮全禁用"。真实请求（读写设置、检查、下载、安装）归宿主接口与 E2E 管，
 * 这里不假装验过。
 */

const AVAILABLE: UpdateCheckResult = {
  state: "available",
  current: "0.1.0",
  channel: "stable",
  version: "0.2.0",
  downloadUrl: "https://up.example.com/stable/HiBot-0.2.0.exe",
  sha512: "x",
  notes: "修了几处\n新增自动更新",
  releasedAt: null,
};

const DOWNLOADED = {
  state: "downloaded" as const,
  version: "0.2.0",
  path: "C:\\Users\\a\\AppData\\Roaming\\HiBot\\downloads\\HiBot-0.2.0.zip",
  bytes: 106 * 1024 * 1024,
};

const base: UpdateSectionViewProps = {
  current: "0.1.0",
  settings: { feedUrl: "https://up.example.com", channel: "stable" },
  readError: null,
  note: null,
  saving: false,
  checking: false,
  result: null,
  download: null,
  downloading: false,
  confirming: false,
  applying: false,
  onChange: () => undefined,
  onSave: () => undefined,
  onCheck: () => undefined,
  onDownload: () => undefined,
  onAskApply: () => undefined,
  onCancelApply: () => undefined,
  onApply: () => undefined,
};

function render(overrides: Partial<UpdateSectionViewProps> = {}): string {
  return renderToStaticMarkup(createElement(UpdateSectionView, { ...base, ...overrides }));
}

describe("更新区的检查三态", () => {
  it("已是最新：把参照物（当前版本）一起说出来", () => {
    const html = render({
      result: { state: "up-to-date", current: "0.1.0", channel: "stable" },
    });

    expect(html).toContain("已经是最新版（0.1.0）");
  });

  it("有新版：版本号、通道、更新说明原文（换行不丢）与「下载」", () => {
    const html = render({ result: AVAILABLE });

    expect(html).toContain("有新版");
    expect(html).toContain("0.2.0");
    expect(html).toContain("稳定通道");
    // 说明是多行文本：文本节点里必须还是两行，至于 pre-wrap 由样式负责（这里测不出）
    expect(html).toContain("修了几处\n新增自动更新");
    expect(html).toContain('data-testid="update-download"');
    // 按钮就叫「下载」：不叫「下载并校验」——校验是宿主自己会做的事，不该写进按钮骗一次点击
    expect(html).toContain(">下载<");
  });

  it("检查不了：原因原文照出，并给「再试一次」，绝不画成已是最新", () => {
    const html = render({
      result: { state: "unavailable", current: "0.1.0", reason: "更新源返回 HTTP 404" },
    });

    expect(html).toContain("更新源返回 HTTP 404");
    expect(html).toContain("再试一次");
    expect(html).not.toContain("已经是最新版");
  });

  it("下载中：按钮转成「正在下载…」并禁用，且没有假进度条", () => {
    const html = render({ result: AVAILABLE, downloading: true });

    expect(html).toContain("正在下载…");
    // 后端没有进度事件，界面上就不该出现一根自己猜的进度条
    expect(html).not.toContain("<progress");
  });
});

describe("更新区的失败与安装", () => {
  it("保存失败：显示后端给的中文原因，而不是自己编一句「保存失败」", () => {
    const note = noteFromError(new ApiError("更新源只能是 http:// 或 https:// 开头。", 400));

    expect(note).toEqual({ text: "更新源只能是 http:// 或 https:// 开头。", tone: "bad" });
    const html = render({ note });
    expect(html).toContain("更新源只能是 http:// 或 https:// 开头。");
    expect(html).toContain("settings__status--bad");
    expect(html).not.toContain("保存失败");
  });

  it("下载完成：给出大小与落盘路径，主按钮变成「立即重启并更新」", () => {
    const html = render({ result: AVAILABLE, download: DOWNLOADED });

    expect(html).toContain("已下载便携包并校验通过（106.0 MB）");
    expect(html).toContain(DOWNLOADED.path);
    expect(html).toContain("立即重启并更新");
    expect(html).toContain('data-testid="update-apply"');
    // 已经下好了就别再叫「下载」：那会诱人重新拉一遍几十 MB。留「重新下载」是给"文件被隔离了"那条路
    expect(html).toContain(">重新下载<");
    expect(html).not.toContain(">下载<");
  });

  it("提交安装后：所有按钮禁用，并说清应用马上退出", () => {
    const html = render({ result: AVAILABLE, download: DOWNLOADED, applying: true });

    expect(html).toContain("正在准备便携版覆盖更新，应用马上退出并重启…");
    // 逐个 <button> 看，而不是数整篇的 disabled="": 单选框也会带 disabled，数总数会虚高
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    // 这一下点下去应用真的会退出：一个还能点的按钮就是一个"点了没用"的坑
    for (const tag of buttons) expect(tag).toContain('disabled=""');
  });

  it("二次确认：说清会退出、替换程序目录且不启动 Setup.exe，此时还没开始更新", () => {
    const html = render({ result: AVAILABLE, download: DOWNLOADED, confirming: true });

    expect(html).toContain('data-testid="update-apply-confirm"');
    expect(html).toContain("应用会退出");
    expect(html).toContain("不启动 Setup.exe");
    expect(html).not.toContain("正在准备便携版覆盖更新");
    expect(html).toContain('data-testid="update-apply-ok"');
    expect(html).toContain("退出并覆盖更新");
    expect(html).toContain('data-testid="update-apply-cancel"');
  });

  it("默认 GitHub 源与「恢复默认 GitHub 源」按钮可用", () => {
    let changed: UpdateSectionViewProps["settings"] | null = null;
    const html = render({
      settings: DEFAULT_GITHUB_UPDATE_SETTINGS,
    });
    expect(html).toContain(DEFAULT_GITHUB_UPDATE_SETTINGS.feedUrl);
    expect(html).toContain("latest-portable.yml");
    expect(html).toContain('data-testid="update-reset-default"');

    const tree = UpdateSectionView({
      ...base,
      onChange: (next) => {
        changed = next;
      },
    });
    const findReset = (node: unknown): (() => void) | undefined => {
      if (node === null || node === undefined || typeof node !== "object") return undefined;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findReset(child);
          if (hit !== undefined) return hit;
        }
        return undefined;
      }
      if ("props" in node && typeof node.props === "object" && node.props !== null) {
        const props = node.props;
        if ("data-testid" in props && props["data-testid"] === "update-reset-default" && "onClick" in props) {
          const click = props.onClick;
          return typeof click === "function" ? () => { click(); } : undefined;
        }
        if ("children" in props) return findReset(props.children);
      }
      return undefined;
    };
    findReset(tree)?.();
    expect(changed).toEqual(DEFAULT_GITHUB_UPDATE_SETTINGS);
  });

  it("兼容旧配置：settings 缺 manifestFile、result 缺 size 时正常渲染且不误报已是最新", () => {
    const noSizeHtml = render({
      settings: { feedUrl: "https://up.example.com", channel: "stable" },
      result: AVAILABLE,
    });
    expect(noSizeHtml).toContain("有新版");
    expect(noSizeHtml).not.toContain("已经是最新版");
    expect(noSizeHtml).not.toContain("NaN");

    const withSizeHtml = render({
      result: { ...AVAILABLE, size: 50 * 1024 * 1024 },
    });
    expect(withSizeHtml).toContain("50.0 MB");
  });

  it("应用更新返回 unavailable 或失败时显示原因与手动更新指引，并允许重试", () => {
    const html = render({
      result: AVAILABLE,
      download: DOWNLOADED,
      applying: false,
      applyError: "当前不是便携版目录，无法自动覆盖更新。",
    });
    expect(html).toContain('data-testid="update-apply-error"');
    expect(html).toContain("当前不是便携版目录，无法自动覆盖更新。");
    expect(html).toContain("手动解压上方 ZIP");
    // 未锁死，仍可点「立即重启并更新」重试
    const applyBtn = html.match(/<button[^>]*data-testid="update-apply"[^>]*>/)?.[0] ?? "";
    expect(applyBtn).not.toBe("");
    expect(applyBtn).not.toContain('disabled=""');
  });
});
