import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_WINDOWS } from "./windows.js";
import {
  CASCADE_STEP,
  DEFAULT_HEIGHT,
  DEFAULT_WIDTH,
  MIN_HEIGHT,
  MIN_WIDTH,
  cascade,
  clampToVisibleScreen,
  parseWindowLayout,
  parseWindowState,
  readWindowLayout,
  writeWindowLayout,
  type DisplayLike,
  type WindowState,
} from "./window-state.js";

/** 主屏 1920×1080、任务栏 40px；副屏在右边 */
const primary: DisplayLike = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const secondary: DisplayLike = { workArea: { x: 1920, y: 0, width: 1280, height: 1024 } };

function state(patch: Partial<WindowState> = {}): WindowState {
  return { x: 100, y: 80, width: 1280, height: 820, maximized: false, ...patch };
}

describe("校验落盘的窗口状态", () => {
  it("正常值原样取整", () => {
    expect(parseWindowState({ x: 10.4, y: 20.6, width: 1280, height: 820, maximized: true })).toEqual({
      x: 10,
      y: 21,
      width: 1280,
      height: 820,
      maximized: true,
    });
  });

  it("坏数据一律当没记住：非对象、缺字段、NaN、尺寸为 0", () => {
    expect(parseWindowState(null)).toBeNull();
    expect(parseWindowState("{}")).toBeNull();
    expect(parseWindowState([])).toBeNull();
    expect(parseWindowState({ x: 10, y: 20, width: 1280 })).toBeNull();
    // 旧版本写的 NaN 会以 null 落盘（JSON 不认 NaN），这两种都要挡住
    expect(parseWindowState({ x: null, y: 20, width: 1280, height: 820 })).toBeNull();
    expect(parseWindowState({ x: 10, y: 20, width: 0, height: 820 })).toBeNull();
  });
});

describe("恢复窗口位置", () => {
  it("没有记忆时在主屏居中，尺寸不会超过工作区", () => {
    const restored = clampToVisibleScreen(null, [primary]);
    expect(restored).toEqual({
      x: Math.round((1920 - DEFAULT_WIDTH) / 2),
      y: Math.round((1040 - DEFAULT_HEIGHT) / 2),
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
      maximized: false,
    });
  });

  it("坐标属于一块已经拔掉的副屏：回主屏居中，而不是留在屏幕外（P-01）", () => {
    const restored = clampToVisibleScreen(state({ x: 2400, y: 300 }), [primary]);
    expect(restored.x).toBe(Math.round((1920 - 1280) / 2));
    expect(restored.y).toBe(Math.round((1040 - 820) / 2));
    expect(restored.width).toBe(1280);
  });

  it("记在副屏上的窗口原样恢复", () => {
    const restored = clampToVisibleScreen(state({ x: 2400, y: 300 }), [primary, secondary]);
    expect(restored).toMatchObject({ x: 2400, y: 300, width: 1280, height: 820 });
  });

  it("跨屏摆着的窗口不动：标题栏还抓得到就别为了「完全可见」把它拽回来", () => {
    // 左半在主屏、右半在副屏，标题栏横跨两块屏
    const restored = clampToVisibleScreen(state({ x: 1600, y: 100 }), [primary, secondary]);
    expect(restored.x).toBe(1600);
    expect(restored.y).toBe(100);
  });

  it("只有右下角露在屏幕里：平移进这块屏", () => {
    // 顶边在屏幕上方之外 → 标题栏抓不到
    const restored = clampToVisibleScreen(state({ x: 100, y: -300 }), [primary]);
    expect(restored.y).toBe(0);
    expect(restored.x).toBe(100);
  });

  it("尺寸小于下限时抬到最小值，大于工作区时压到工作区", () => {
    const tiny = clampToVisibleScreen(state({ x: 200, y: 200, width: 200, height: 120 }), [primary]);
    expect(tiny.width).toBe(MIN_WIDTH);
    expect(tiny.height).toBe(MIN_HEIGHT);

    const huge = clampToVisibleScreen(state({ x: 0, y: 0, width: 4000, height: 3000 }), [primary]);
    expect(huge.width).toBe(1920);
    expect(huge.height).toBe(1040);
  });

  it("工作区比最小尺寸还小（小屏/缩放拉满）：以工作区为准，不越界", () => {
    const small: DisplayLike = { workArea: { x: 0, y: 0, width: 640, height: 480 } };
    const restored = clampToVisibleScreen(state({ x: 0, y: 0, width: 1280, height: 820 }), [small]);
    expect(restored.width).toBe(640);
    expect(restored.height).toBe(480);
    expect(restored.x).toBe(0);
    expect(restored.y).toBe(0);
  });

  it("最大化状态跟着走", () => {
    const restored = clampToVisibleScreen(state({ maximized: true }), [primary]);
    expect(restored.maximized).toBe(true);
  });

  it("一个显示器都读不到时也不返回 NaN", () => {
    const restored = clampToVisibleScreen(state(), []);
    expect(Number.isFinite(restored.x)).toBe(true);
    expect(Number.isFinite(restored.y)).toBe(true);
    expect(restored.width).toBeGreaterThan(0);
  });
});

describe("多窗口布局记忆", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function uiFileWith(record: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "hibot-window-state-"));
    dirs.push(dir);
    const file = join(dir, "ui.json");
    writeFileSync(file, JSON.stringify(record), "utf8");
    return file;
  }

  it("新窗口从最近那扇级联出来：尺寸照抄，往右下挪一步，不以最大化出生", () => {
    const next = cascade(state({ maximized: true }));
    expect(next).toEqual({
      x: 100 + CASCADE_STEP,
      y: 80 + CASCADE_STEP,
      width: 1280,
      height: 820,
      maximized: false,
    });
  });

  it("级联挪出屏幕的那一步会被 clampToVisibleScreen 拉回来（副屏拔掉也碰不到）", () => {
    // 贴着工作区右下角再挪 +32 就出界了：标题栏还抓得到，但宽度会被压回工作区
    const buried = cascade(state({ x: 1900, y: 1030, width: 1280, height: 820 }));
    const restored = clampToVisibleScreen(buried, [primary]);
    expect(restored.x + restored.width).toBeLessThanOrEqual(1920);
    expect(restored.y).toBeGreaterThanOrEqual(0);
    expect(restored.width).toBe(1280);
  });

  it("没有 windows 字段时退回旧字段 window，当作 0 号槽位", () => {
    expect(parseWindowLayout({ window: { x: 10, y: 20, width: 1280, height: 820, maximized: false } })).toEqual([
      { x: 10, y: 20, width: 1280, height: 820, maximized: false },
    ]);
  });

  it("windows 存在时以它为准：旧字段是给没升级的版本写的，不该盖过新形状", () => {
    const layout = parseWindowLayout({
      window: { x: 10, y: 20, width: 1280, height: 820 },
      windows: [null, { x: 300, y: 200, width: 800, height: 600 }],
    });
    expect(layout).toEqual([null, { x: 300, y: 200, width: 800, height: 600, maximized: false }]);
  });

  it("坏槽位只影响自己：那一格当没记忆，别的槽位照常恢复", () => {
    const layout = parseWindowLayout({ windows: [{ x: null, y: 1, width: 1, height: 1 }, state()] });
    expect(layout[0]).toBeNull();
    expect(layout[1]).toMatchObject({ x: 100, y: 80 });
  });

  it("不是对象、槽位太多、根本没有字段时都安全落地", () => {
    expect(parseWindowLayout(null)).toEqual([]);
    expect(parseWindowLayout("{}")).toEqual([]);
    expect(parseWindowLayout([])).toEqual([]);
    expect(parseWindowLayout({})).toEqual([]);
    // 被手改成一个几十万项的数组时只解析前 MAX_WINDOWS 格
    const many = Array.from({ length: MAX_WINDOWS + 50 }, () => ({ x: 0, y: 0, width: 900, height: 700 }));
    expect(parseWindowLayout({ windows: many })).toHaveLength(MAX_WINDOWS);
  });

  it("落盘再读回：布局能取回，冲突的偏好键原样保留，旧字段同步成 0 号槽位", () => {
    const file = uiFileWith({ theme: "dark", closeToTray: false });
    writeWindowLayout(file, [state(), null, state({ x: 400, y: 300 })]);

    expect(readWindowLayout(file)).toEqual([state(), null, state({ x: 400, y: 300 })]);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    // 偏好不能被这次写布局擦掉
    expect(raw.theme).toBe("dark");
    expect(raw.closeToTray).toBe(false);
    // 旧版本只认 window：它必须是 0 号槽位
    expect(raw.window).toMatchObject({ x: 100, y: 80 });
  });

  it("关掉「记住窗口」时写空布局：旧字段也一起抹掉，下次启动是真·默认位置", () => {
    const file = uiFileWith({ window: state() });
    writeWindowLayout(file, []);
    expect(readWindowLayout(file)).toEqual([]);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(raw.window).toBeNull();
    expect(raw.windows).toEqual([]);
  });

  it("文件不存在 / 坏 JSON 时不抛：当成没有记忆", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-window-state-"));
    dirs.push(dir);
    expect(readWindowLayout(join(dir, "ui.json"))).toEqual([]);
    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{ not json", "utf8");
    expect(readWindowLayout(broken)).toEqual([]);
  });
});

