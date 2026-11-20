import { describe, expect, it, vi } from "vitest";
import { buildTrayMenu, type TrayHandlers } from "./tray.js";

/**
 * 把 electron 模块换成空壳。
 *
 * tray.ts 顶层 import 了 Menu / Tray / nativeImage，而真 Electron 在 vitest 里没有进程可以挂，
 * 一 require 就去找二进制（离线机器上还会尝试下载）。这里测的是纯数据的菜单模板，
 * 三个真构造函数一个都用不到——给个形状让 import 过得去即可。
 */
vi.mock("electron", () => ({
  Menu: { buildFromTemplate: (template: unknown) => template },
  // 空壳套一个成员：这里只测菜单模板，真 Tray 一个都用不到
  Tray: class {
    setToolTip(): void {}
  },
  nativeImage: { createFromBuffer: () => ({ setTemplateImage: () => undefined }) },
}));

/**
 * 托盘菜单的纯逻辑。
 *
 * 真托盘（new Tray / Menu.buildFromTemplate / 系统托盘区）在无头环境里起不来，
 * 而托盘之前的证据只有"读代码相信"。菜单模板是纯数据，这里把它的产品语义钉住：
 * 有哪几项、什么顺序、点下去调哪条 handler——三项里最容易坏的是最后一项
 * （把「新建对话」接到 newWindow 上，用户点出来的是新窗口，测试却照样绿）。
 *
 * "点真图标会怎样"由 e2e/tray-multiwindow.spec.ts 用 app.evaluate 调同一批 handler 覆盖。
 */

function makeHandlers(): TrayHandlers {
  return { open: vi.fn(), newWindow: vi.fn(), newChat: vi.fn(), quit: vi.fn() };
}

describe("托盘菜单模板", () => {
  it("文案与顺序不变：打开 → 新建窗口 → 新建对话 → 分隔线 → 退出", () => {
    // 用户的肌肉记忆就在这个顺序上（「打开」永远第一），改顺序是一次产品变更
    const menu = buildTrayMenu(makeHandlers());
    expect(menu.map((item) => (item.type === "separator" ? "---" : item.label))).toEqual([
      "打开 HiBot",
      "新建窗口",
      "新建对话",
      "---",
      "退出 HiBot",
    ]);
  });

  it("四项各接各的 handler，没有互相接错", () => {
    const handlers = makeHandlers();
    const [open, newWindow, newChat, quit] = buildTrayMenu(handlers).filter((item) => item.type !== "separator");
    expect(open?.click).toBe(handlers.open);
    expect(newWindow?.click).toBe(handlers.newWindow);
    expect(newChat?.click).toBe(handlers.newChat);
    expect(quit?.click).toBe(handlers.quit);
  });

  it("点下去真的会调那条 handler（不是包了一层空壳）", () => {
    const handlers = makeHandlers();
    const [, , newChat] = buildTrayMenu(handlers).filter((item) => item.type !== "separator");
    // Electron 调用 click 时给三层参数，但处理器里没人用它们：这里只给个形状就够
    newChat?.click?.(undefined as never, undefined as never, undefined as never);
    expect(handlers.newChat).toHaveBeenCalledTimes(1);
    expect(handlers.open).not.toHaveBeenCalled();
  });
});
