import { describe, expect, it } from "vitest";
import { MAX_WINDOWS, createWindowRegistry, type WindowLike } from "./windows.js";

/**
 * 假窗口：真实 BrowserWindow 起不来，而注册表只用到 id 与 isDestroyed()。
 * destroyed 是可改的，用来模拟"close 已发生、closed 还没派发"这一段真实存在的窗口状态。
 */
interface FakeWindow extends WindowLike {
  destroyed: boolean;
}

function fake(id: number): FakeWindow {
  return {
    id,
    destroyed: false,
    isDestroyed(): boolean {
      return this.destroyed;
    },
  };
}

describe("窗口注册表", () => {
  it("槽位按最小空闲号分配：关掉的那扇的槽位由下一扇接手", () => {
    const registry = createWindowRegistry<FakeWindow>();
    const a = fake(1);
    const b = fake(2);
    registry.add(a, registry.nextSlot());
    registry.add(b, registry.nextSlot());
    expect(registry.slotOf(a.id)).toBe(0);
    expect(registry.slotOf(b.id)).toBe(1);
    // 新窗口之前先问 nextSlot：那时窗口还不存在，槽位号得先算出来
    expect(registry.nextSlot()).toBe(2);

    registry.remove(b.id);
    expect(registry.nextSlot()).toBe(1);
    expect(registry.count()).toBe(1);
  });

  it("recent 优先最后获得焦点的那扇，而不是最后创建的", () => {
    const registry = createWindowRegistry<FakeWindow>();
    const a = fake(1);
    const b = fake(2);
    registry.add(a, registry.nextSlot());
    registry.add(b, registry.nextSlot());
    // 无头模式下从未有窗口获得焦点：退到最近新建的那扇
    expect(registry.recent()).toBe(b);

    registry.noteFocused(a.id);
    expect(registry.recent()).toBe(a);
  });

  it("焦点窗口被销毁（close 已发生、closed 未到）时退回最近新建的活窗口", () => {
    const registry = createWindowRegistry<FakeWindow>();
    const a = fake(1);
    const b = fake(2);
    registry.add(a, registry.nextSlot());
    registry.add(b, registry.nextSlot());
    registry.noteFocused(a.id);
    a.destroyed = true;
    expect(registry.recent()).toBe(b);
    expect(registry.list().map((win) => win.id)).toEqual([2]);
  });

  it("remove 会清掉指向它的焦点记号：否则 recent 一直去查一个死 id", () => {
    const registry = createWindowRegistry<FakeWindow>();
    const a = fake(1);
    const b = fake(2);
    registry.add(a, registry.nextSlot());
    registry.add(b, registry.nextSlot());
    registry.noteFocused(b.id);
    registry.remove(b.id);
    // 不清理的话这里仍然返回 b（已经不在注册表里）；清理后回到 a
    expect(registry.recent()).toBe(a);
    expect(registry.get(b.id)).toBeUndefined();
  });

  it("没有窗口时 recent 返回 undefined（调用方据此新建一扇）", () => {
    const registry = createWindowRegistry<FakeWindow>();
    expect(registry.recent()).toBeUndefined();
    expect(registry.list()).toEqual([]);
    expect(registry.nextSlot()).toBe(0);
  });

  it("未登记的窗口不会成为焦点记号", () => {
    const registry = createWindowRegistry<FakeWindow>();
    const a = fake(1);
    registry.add(a, registry.nextSlot());
    registry.noteFocused(999);
    expect(registry.recent()).toBe(a);
  });

  it("上限是个正数（到顶后调用方改聚焦，见 main/index.ts）", () => {
    expect(MAX_WINDOWS).toBeGreaterThan(1);
  });
});
