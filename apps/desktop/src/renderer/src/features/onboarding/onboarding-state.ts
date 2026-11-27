/**
 * 启动向导（HIB-053）的进度模型。
 *
 * 为什么单独一层纯函数：
 * - 「中途关掉应用，下次从原步骤继续」要求进度能落盘、能读回、能校验坏数据；
 * - 「密钥不落 localStorage」是一条安全约束，必须由**写出路径**保证，
 *   而不是靠每个调用点记得别把 apiKey 传进来。所以 write 只挑白名单字段。
 *
 * 存储里永远只有"已配置"这个事实与密钥尾号；真正的密钥在宿主的 safeStorage 里，
 * 界面连明文都看不到。
 */

/** localStorage 键。名字带模块前缀：改它会丢掉老用户的进度 */
export const ONBOARDING_STORAGE_KEY = "hibot.onboarding";

/** 三步：接模型 → 认识第一位同事 → 试一句话 */
export type OnboardingStep = 1 | 2 | 3;

/** 第一位同事的名字默认值：宿主种下的那只就叫这个 */
export const DEFAULT_BOT_NAME = "HiBot";

/** 第三步的示例句：直接指向一个能跑通的真实能力（读工作区），而不是"你好" */
export const ONBOARDING_EXAMPLE = "看看我的工作区里有什么文件";

export interface OnboardingDraft {
  step: OnboardingStep;
  baseURL: string;
  model: string;
  /**
   * 宿主那边已经配好模型了（密钥在 safeStorage 里）。
   *
   * 只记这个布尔值，不记密钥——"配过了"和"密钥是什么"是两件事，
   * 前者需要跨重启保留，后者一步都不该出宿主进程。
   */
  modelConfigured: boolean;
  /** 密钥尾号，用来在"已配置"后面补一句"…1111"。它本身就是界面可见信息 */
  modelTail: string | null;
  botName: string;
  /** preset:<id> 或 upload:<id>；null = 用 emoji 兜底 */
  avatar: string | null;
  persona: string;
  /** 第二步建出来的那只 Bot 的 id：第三步要它才能发消息，重启后也要能找回 */
  botId: string | null;
  /** 用户明确点了「跳过」：不再自动弹向导，但界面仍如实显示"还没配模型" */
  skipped: boolean;
  /** 三步都走完了：以后启动直接进主界面 */
  finished: boolean;
}

export const EMPTY_ONBOARDING_DRAFT: OnboardingDraft = {
  step: 1,
  baseURL: "",
  model: "",
  modelConfigured: false,
  modelTail: null,
  botName: DEFAULT_BOT_NAME,
  // 默认用生图角色头像：新用户第一眼看到的是"一个同事"，不是一枚图标
  avatar: "preset:clay-violet",
  persona: "",
  botId: null,
  skipped: false,
  finished: false,
};

/** 只取用到的那几个方法：单测传假实现，不必引 jsdom */
export interface OnboardingStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const str = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback;

const bool = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : fallback;

const nullableStr = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** 步骤只认 1/2/3；读到 7 这种就退回第一步，不让界面停在一个不存在的步骤上 */
function toStep(value: unknown): OnboardingStep {
  return value === 2 || value === 3 ? value : 1;
}

/**
 * 读进度。
 *
 * 坏 JSON、字段类型不对、存储被禁——一律退回初始值：向导起点是安全的，
 * 而"读到半个草稿就崩"会让应用每次启动都起不来。
 */
export function readOnboarding(store: OnboardingStore | null): OnboardingDraft {
  if (store === null) return EMPTY_ONBOARDING_DRAFT;
  let raw: string | null;
  try {
    raw = store.getItem(ONBOARDING_STORAGE_KEY);
  } catch {
    return EMPTY_ONBOARDING_DRAFT;
  }
  if (raw === null) return EMPTY_ONBOARDING_DRAFT;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_ONBOARDING_DRAFT;
  }
  if (typeof parsed !== "object" || parsed === null) return EMPTY_ONBOARDING_DRAFT;
  const record = parsed as Record<string, unknown>;
  return {
    step: toStep(record["step"]),
    baseURL: str(record["baseURL"], ""),
    model: str(record["model"], ""),
    modelConfigured: bool(record["modelConfigured"], false),
    modelTail: nullableStr(record["modelTail"]),
    botName: str(record["botName"], DEFAULT_BOT_NAME),
    avatar: nullableStr(record["avatar"]),
    persona: str(record["persona"], ""),
    botId: nullableStr(record["botId"]),
    skipped: bool(record["skipped"], false),
    finished: bool(record["finished"], false),
  };
}

/**
 * 写进度。
 *
 * 显式逐字段拼出对象，**绝不** `{...draft}`：那样任何一次"顺手在 draft 上加个 apiKey"
 * 都会把密钥写进 localStorage，而这条路径没有任何测试能靠肉眼发现。
 * 白名单在这里就是那条安全边界本身。
 */
export function writeOnboarding(store: OnboardingStore | null, draft: OnboardingDraft): void {
  if (store === null) return;
  const body = {
    step: draft.step,
    baseURL: draft.baseURL,
    model: draft.model,
    modelConfigured: draft.modelConfigured,
    modelTail: draft.modelTail,
    botName: draft.botName,
    avatar: draft.avatar,
    persona: draft.persona,
    botId: draft.botId,
    skipped: draft.skipped,
    finished: draft.finished,
  };
  try {
    store.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(body));
  } catch {
    // 写不进去只是这次不记住进度：向导照常能用，不该因此起不来
  }
}

/** 清掉进度（"重新走向导"用）。读不到就当没有 */
export function clearOnboarding(store: OnboardingStore | null): void {
  if (store === null) return;
  try {
    store.removeItem(ONBOARDING_STORAGE_KEY);
  } catch {
    // 同上
  }
}

export interface OnboardingGate {
  draft: OnboardingDraft;
  /** 宿主报的"用户自己配的模型是否可用"。null = 还没问到 */
  modelReady: boolean | null;
  /** 左栏里至少有一只 Bot */
  hasBot: boolean;
  /** 模型是宿主注入的（E2E / 开发用的 mock）：本来就能聊，不该弹配置向导 */
  injectedModel: boolean;
}

/**
 * 要不要走向导。
 *
 * 顺序就是优先级，每一条都对应一个真实场景：
 * 1. 注入模型 → 不弹（否则所有 E2E 与开发模式都会被向导挡住，而它们本来就能聊）；
 * 2. 走完或明确跳过 → 不弹（"跳过"是用户的决定，每次启动再弹一遍等于没给这个按钮）；
 * 3. 上次停在第二/三步 → 接着走（这就是"中途关掉应用"的恢复路径）；
 * 4. 还没问到宿主 → 不弹（闪一下向导再消失比不弹更糟）；
 * 5. 模型没配 / 一只 Bot 都没有 → 弹。
 */
export function shouldShowOnboarding(input: OnboardingGate): boolean {
  const { draft, modelReady, hasBot, injectedModel } = input;
  if (injectedModel) return false;
  if (draft.finished || draft.skipped) return false;
  if (draft.step > 1) return true;
  if (modelReady === null) return false;
  return modelReady === false || !hasBot;
}

/**
 * 第二步/第三步之间的一致性校正。
 *
 * 重启后停在第三步、但那只 Bot 已经被删掉（或换了数据目录）时，向导不能停在一个
 * 发不出消息的页面上：退回第二步让用户重新建一只，比让他点一个必然失败的按钮好。
 */
export function normalizeResume(
  draft: OnboardingDraft,
  botExists: boolean,
): OnboardingDraft {
  if (draft.step === 3 && (draft.botId === null || !botExists)) {
    return { ...draft, step: 2, botId: null };
  }
  return draft;
}
