import { describe, expect, it } from "vitest";
import { BOOT_SKELETON_ID, removeBootSkeleton } from "./boot-skeleton.js";

/**
 * 骨架摘除的纯逻辑部分。
 *
 * 这里只测"摘不摘得掉"：真正决定它什么时候摘的观察者要 DOM 与 MutationObserver，
 * 单测环境没有 jsdom（见 README 的测试约定），那一段由 e2e/lcp.spec.ts 兜底——
 * 它会在真窗口里断言"输入框可交互时骨架已经不在了"。
 */
interface ElementLike {
  remove(): void;
}

/** 假 document：只实现 getElementById，够 removeBootSkeleton 用 */
function fakeDoc(present: boolean): {
  doc: Pick<Document, "getElementById">;
  state: { removed: number; lookups: string[] };
} {
  const state = { removed: 0, lookups: [] as string[] };
  const doc = {
    getElementById(id: string): ElementLike | null {
      state.lookups.push(id);
      if (id !== BOOT_SKELETON_ID || !present) return null;
      return {
        remove(): void {
          state.removed += 1;
        },
      };
    },
  };
  return { doc: doc as unknown as Pick<Document, "getElementById">, state };
}

describe("首屏静态骨架", () => {
  it("骨架在 DOM 里时摘掉并返回 true", () => {
    const fake = fakeDoc(true);
    expect(removeBootSkeleton(fake.doc)).toBe(true);
    expect(fake.state.removed).toBe(1);
  });

  it("没有骨架时是 no-op（重复调用不抛错），返回 false", () => {
    const fake = fakeDoc(false);
    expect(removeBootSkeleton(fake.doc)).toBe(false);
    expect(removeBootSkeleton(fake.doc)).toBe(false);
    expect(fake.state.removed).toBe(0);
  });

  it("只按 id 找自己的节点，不误伤 #root", () => {
    const fake = fakeDoc(true);
    removeBootSkeleton(fake.doc);
    expect(fake.state.lookups).toEqual([BOOT_SKELETON_ID]);
  });
});
