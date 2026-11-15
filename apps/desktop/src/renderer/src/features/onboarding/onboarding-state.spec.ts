import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOT_NAME,
  EMPTY_ONBOARDING_DRAFT,
  ONBOARDING_STORAGE_KEY,
  type OnboardingDraft,
  clearOnboarding,
  normalizeResume,
  readOnboarding,
  shouldShowOnboarding,
  writeOnboarding,
} from "./onboarding-state.js";

/** 假 localStorage：只实现用到的那三个方法，不必引 jsdom */
function fakeStore(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string): string | null => map.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      map.set(key, value);
    },
    removeItem: (key: string): void => {
      map.delete(key);
    },
    /** 测试断言用：把存进去的原始文本摊出来 */
    raw: (): string | null => map.get(ONBOARDING_STORAGE_KEY) ?? null,
  };
}

const draft = (overrides: Partial<OnboardingDraft> = {}): OnboardingDraft => ({
  ...EMPTY_ONBOARDING_DRAFT,
  ...overrides,
});

describe("向导进度读写", () => {
  it("没存过时返回初始进度，不抛", () => {
    expect(readOnboarding(fakeStore())).toEqual(EMPTY_ONBOARDING_DRAFT);
  });

  it("写进去能读回来（步骤与已填内容都在）", () => {
    const store = fakeStore();
    const saved = draft({
      step: 2,
      baseURL: "https://gw.example.com/v1",
      model: "deepseek-v3.2",
      modelConfigured: true,
      modelTail: "1234",
      botName: "小周",
      avatar: "preset:animal-fox",
      persona: "你是小周，说话直接。",
    });
    writeOnboarding(store, saved);
    expect(readOnboarding(store)).toEqual(saved);
  });

  it("中途关掉应用：下次从原步骤继续", () => {
    const store = fakeStore();
    writeOnboarding(store, draft({ step: 3, botId: "a-1", botName: "小周" }));
    // 模拟重启：同一份存储，新的一次读
    const resumed = readOnboarding(store);
    expect(resumed.step).toBe(3);
    expect(resumed.botId).toBe("a-1");
    expect(resumed.botName).toBe("小周");
  });

  it("坏 JSON / 非法步骤 / 存储抛错都退回初始值，不让应用起不来", () => {
    expect(readOnboarding(fakeStore({ [ONBOARDING_STORAGE_KEY]: "{ 这不是 JSON" }))).toEqual(
      EMPTY_ONBOARDING_DRAFT,
    );
    expect(readOnboarding(fakeStore({ [ONBOARDING_STORAGE_KEY]: "null" }))).toEqual(
      EMPTY_ONBOARDING_DRAFT,
    );
    // step: 7 不存在：退回第一步，而不是让界面停在一个不存在的页面上
    expect(readOnboarding(fakeStore({ [ONBOARDING_STORAGE_KEY]: '{"step":7}' })).step).toBe(1);
    const throwing = {
      getItem: (): string | null => {
        throw new Error("存储被禁");
      },
      setItem: (): void => undefined,
      removeItem: (): void => undefined,
    };
    expect(readOnboarding(throwing)).toEqual(EMPTY_ONBOARDING_DRAFT);
  });

  it("字段类型不对时逐项退化，不整份作废", () => {
    const store = fakeStore({
      [ONBOARDING_STORAGE_KEY]: JSON.stringify({ step: 2, botName: 42, avatar: "", persona: "x" }),
    });
    const read = readOnboarding(store);
    expect(read.step).toBe(2);
    // 名字是数字 → 退回默认名；空串头像 → null
    expect(read.botName).toBe(DEFAULT_BOT_NAME);
    expect(read.avatar).toBeNull();
    expect(read.persona).toBe("x");
  });

  it("清掉进度后读回初始值", () => {
    const store = fakeStore();
    writeOnboarding(store, draft({ step: 2 }));
    clearOnboarding(store);
    expect(readOnboarding(store)).toEqual(EMPTY_ONBOARDING_DRAFT);
  });
});

describe("密钥不落 localStorage", () => {
  it("写入的原始文本里没有任何密钥痕迹", () => {
    const store = fakeStore();
    // 模拟"有人顺手在 draft 上挂了一把密钥"：白名单写入必须把它挡在外面
    const tainted = {
      ...draft({ step: 1, modelConfigured: true, modelTail: "1234" }),
      apiKey: "sk-super-secret-1234",
    } as OnboardingDraft;
    writeOnboarding(store, tainted);

    const raw = store.raw() ?? "";
    expect(raw).not.toContain("sk-super-secret-1234");
    expect(raw).not.toContain("apiKey");
    // 但"已配置"这个事实与尾号必须留下：界面靠它显示「已配置（sk-…1234）」
    expect(raw).toContain('"modelConfigured":true');
    expect(raw).toContain('"modelTail":"1234"');
  });
});

describe("要不要弹向导", () => {
  it("首次启动（没配模型）要弹", () => {
    expect(
      shouldShowOnboarding({ draft: draft(), modelReady: false, hasBot: true, injectedModel: false }),
    ).toBe(true);
  });

  it("已配模型且至少一只 Bot：直接进主界面", () => {
    expect(
      shouldShowOnboarding({ draft: draft(), modelReady: true, hasBot: true, injectedModel: false }),
    ).toBe(false);
  });

  it("模型配了但一只 Bot 都没有：仍然要弹（第二步要建第一位同事）", () => {
    expect(
      shouldShowOnboarding({ draft: draft(), modelReady: true, hasBot: false, injectedModel: false }),
    ).toBe(true);
  });

  it("走完或跳过之后不再弹", () => {
    expect(
      shouldShowOnboarding({
        draft: draft({ finished: true }),
        modelReady: false,
        hasBot: true,
        injectedModel: false,
      }),
    ).toBe(false);
    expect(
      shouldShowOnboarding({
        draft: draft({ skipped: true }),
        modelReady: false,
        hasBot: true,
        injectedModel: false,
      }),
    ).toBe(false);
  });

  it("停在第二步/第三步：接着走，不看模型状态", () => {
    for (const step of [2, 3] as const) {
      expect(
        shouldShowOnboarding({ draft: draft({ step }), modelReady: true, hasBot: true, injectedModel: false }),
      ).toBe(true);
    }
  });

  it("还没问到宿主时不弹：闪一下向导再消失比不弹更糟", () => {
    expect(
      shouldShowOnboarding({ draft: draft(), modelReady: null, hasBot: true, injectedModel: false }),
    ).toBe(false);
  });

  it("模型是注入的（E2E / 开发 mock）不弹：本来就能聊", () => {
    expect(
      shouldShowOnboarding({ draft: draft(), modelReady: false, hasBot: true, injectedModel: true }),
    ).toBe(false);
  });
});

describe("恢复时的一致性校正", () => {
  it("停在第三步但那只 Bot 没了：退回第二步重新建", () => {
    const resumed = normalizeResume(draft({ step: 3, botId: "gone" }), false);
    expect(resumed.step).toBe(2);
    expect(resumed.botId).toBeNull();
  });

  it("Bot 还在就原样继续", () => {
    const original = draft({ step: 3, botId: "a-1" });
    expect(normalizeResume(original, true)).toBe(original);
  });
});
