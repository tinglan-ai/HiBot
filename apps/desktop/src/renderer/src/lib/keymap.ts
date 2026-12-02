import { formatShortcut, parseShortcut, type Platform, type Shortcut } from "./keys.js";

/**
 * 快捷键注册表（HIB-132/134）。
 *
 * 在这之前键位是"哪里用到哪里写死"：命令面板宿主里一张 bindings 表、命令面板的键帽里
 * 又抄一遍 "Ctrl+N"、速查浮层再抄一遍。三份抄写的直接后果是漂移——改一处忘两处，
 * 用户看到的键和真能按的键对不上。这个文件把三件事合成一份真相：
 * 有哪些命令、它默认是什么键、用户把它改成什么了。
 *
 * 三条约束写在最前面，后面每条规则都从这里推出来：
 * 1. 注册表只描述**能改的东西**。App.tsx 里由 App 自己监听的键（Ctrl+/、Ctrl+Home/End）
 *    也登记进来（否则速查表会漏掉真的能按的键），但标 customizable: false，界面只读；
 * 2. 坏配置不能让界面失效。解析失败一律退回默认，而不是让那条（或全部）键失灵；
 * 3. 存储与界面解耦：读写的纯函数收 overrides 参数，单测不需要 localStorage；
 *    模块级那份状态只为 React 的 useSyncExternalStore 服务（与 lib/theme.ts 同口径）。
 */

/** 存储键。与 hibot.theme / hibot.motion 同一族命名 */
export const KEYMAP_STORAGE_KEY = "hibot.keys";

/**
 * 四组：全局 / 对话 / 审批 / 任务。
 *
 * 分组的意义是"我在哪一屏该按什么"，与速查浮层的四组一一对应。
 * 现在只有前两组有命令（审批与任务里的 Tab/Enter/Esc 是原生焦点行为，不是可注册的命令），
 * 但类型与顺序留全：加一条审批命令时不用再回来改一遍联合类型。
 */
export type KeyGroup = "global" | "chat" | "approval" | "tasks";

export const KEY_GROUPS: readonly { readonly id: KeyGroup; readonly title: string }[] = [
  { id: "global", title: "全局" },
  { id: "chat", title: "对话" },
  { id: "approval", title: "审批" },
  { id: "tasks", title: "任务" },
];

/** 一命令一条。id 与命令面板的动作 id 对齐，改键界面与面板能对上同一件事 */
export interface KeyCommand {
  readonly id: string;
  readonly label: string;
  readonly group: KeyGroup;
  /** 默认键，写法与 lib/keys 的解析器一致（"Ctrl+K"、"Ctrl+,"） */
  readonly defaultShortcut: string;
  readonly customizable: boolean;
  /** 不可改时给界面读的原因：只说"不能改"而不说为什么，用户会以为是坏了 */
  readonly fixedReason?: string;
}

/**
 * 命令表。
 *
 * 顺序就是改键界面与速查表里全局组的顺序：从"最常按"到"最不常按"，
 * Ctrl+1~4 那四个直达键排成一组，用户扫一眼能看出它们是一排。
 *
 * 注意 Ctrl+, 与 Ctrl+4 是**两条命令**而不是一条带两个键：它们各自能被单独改掉，
 * 合成一条就没法表达"我只想换逗号那颗、直达键保持原样"。
 */
export const KEY_COMMANDS: readonly KeyCommand[] = [
  {
    id: "open-palette",
    label: "打开命令面板",
    group: "global",
    defaultShortcut: "Ctrl+K",
    customizable: true,
  },
  {
    id: "open-sessions",
    label: "直接打开「对话」",
    group: "global",
    defaultShortcut: "Ctrl+1",
    customizable: true,
  },
  {
    id: "open-tasks",
    label: "直接打开「任务」",
    group: "global",
    defaultShortcut: "Ctrl+2",
    customizable: true,
  },
  {
    id: "open-approvals",
    label: "直接打开「待你处理」",
    group: "global",
    defaultShortcut: "Ctrl+3",
    customizable: true,
  },
  {
    id: "open-settings-direct",
    label: "直接打开「设置」",
    group: "global",
    defaultShortcut: "Ctrl+4",
    customizable: true,
  },
  {
    id: "open-settings",
    label: "打开设置",
    group: "global",
    defaultShortcut: "Ctrl+,",
    customizable: true,
  },
  {
    id: "new-session",
    label: "新建一个对话",
    group: "global",
    defaultShortcut: "Ctrl+N",
    customizable: true,
  },
  {
    id: "new-window",
    label: "开一扇新窗口",
    group: "global",
    defaultShortcut: "Ctrl+Shift+N",
    customizable: false,
    // 这个键在 preload 里就被接管了（React 还没挂载时按下去也不丢），
    // 渲染器改不了它；不写清原因，用户会以为这一行是坏掉的
    fixedReason: "由外壳（preload）直接接管，固定不可改：它在页面加载前就生效，渲染器里改不动",
  },
  {
    id: "toggle-theme",
    label: "切换浅色 / 深色",
    group: "global",
    defaultShortcut: "Ctrl+Shift+P",
    customizable: true,
  },
  {
    /**
     * 「对话」面板是唯一能按内容搜历史消息的地方（顶栏那颗按钮、命令面板里那条上下文动作
     * 走的都是它），所以"搜索"这条命令做的就是把那个面板打开并把光标放进搜索框。
     * 键用《03-交互》§5.1 的原案 Ctrl+Shift+F（全系统"查找"的手势），外壳的默认菜单里没有它。
     */
    id: "open-search",
    label: "按内容搜索对话",
    group: "global",
    defaultShortcut: "Ctrl+Shift+F",
    customizable: true,
  },
  {
    /**
     * 左边那栏 Bot 列表折叠/展开。《03-交互》§5.1 给的就是 Ctrl+B——VSCode 同一颗键做同一件事，
     * 用户的手已经记住了，换成别的反而要多学一次。
     */
    id: "toggle-sidebar",
    label: "折叠 / 展开左边的 Bot 列表",
    group: "global",
    defaultShortcut: "Ctrl+B",
    customizable: true,
  },
  {
    /*
     * 字号三连：Ctrl+Alt + 那三颗"缩放键"。
     *
     * 为什么不是设计稿里的 Ctrl+= / Ctrl+- / Ctrl+0：外壳没设自己的应用菜单，Electron 于是
     * 挂着默认菜单（File/Edit/View/Window），其中 View 一栏自带 Zoom In / Zoom Out /
     * Actual Size 的加速键，正是这三颗。原生菜单的加速键在渲染器之前就被吃掉，
     * 注册表里写它们的结果是"按下去页面缩放了、我们这条命令一次都没跑"，而且改键也救不回来
     * （改掉之后原生缩放照样在）。加一个 Ctrl+Alt 避开：字母键上的 Ctrl+Alt 才会与 AltGr
     * 撞车，符号键不会。
     */
    id: "font-larger",
    label: "放大字号",
    group: "global",
    defaultShortcut: "Ctrl+Alt+=",
    customizable: true,
  },
  {
    id: "font-smaller",
    label: "缩小字号",
    group: "global",
    defaultShortcut: "Ctrl+Alt+-",
    customizable: true,
  },
  {
    id: "font-reset",
    label: "字号恢复默认",
    group: "global",
    defaultShortcut: "Ctrl+Alt+0",
    customizable: true,
  },
  {
    id: "open-keymap",
    label: "打开 / 关闭这张速查表",
    group: "global",
    defaultShortcut: "Ctrl+/",
    customizable: false,
    // 说清楚"为什么这里没有改按钮"：换掉它就等于换掉唯一能看见键位清单的入口
    fixedReason: "由 App 直接监听，固定不可改：新手用户迷路时，这张表本身要有一个不会被动过的入口",
  },
  {
    /**
     * 上一个 / 下一个对话用 Ctrl+Tab / Ctrl+Shift+Tab：《03-交互》§5.3 的「列表与导航」，
     * 也是浏览器与编辑器里切标签的通用手势；外壳的默认菜单里没有这两颗（有的话才要另选）。
     * 它们在输入框里也照样生效——带 Ctrl 的组合不会被 isEditableElement 那条规则挡掉。
     */
    id: "next-session",
    label: "下一个对话",
    group: "chat",
    defaultShortcut: "Ctrl+Tab",
    customizable: true,
  },
  {
    id: "prev-session",
    label: "上一个对话",
    group: "chat",
    defaultShortcut: "Ctrl+Shift+Tab",
    customizable: true,
  },
  {
    /**
     * 跳到输入框。《03-交互》没写这条，选 Ctrl+L：它是浏览器里「把光标放进可输入处」的那颗键，
     * 而本应用没有地址栏，这颗键在本进程里没有别的占用。
     * 不用裸 /：§5.2 里那个键是「在输入框开头唤起技能与命令列表」，两个动作抢一颗键会打架。
     */
    id: "focus-composer",
    label: "把光标放进输入框",
    group: "chat",
    defaultShortcut: "Ctrl+L",
    customizable: true,
  },
  {
    /**
     * 《03-交互》§5.2 的原案。Ctrl+C 是系统复制（默认菜单 Edit 一栏占着），
     * 加 Shift 才是「复制这条回复」。
     */
    id: "copy-last-reply",
    label: "复制最后一条回复",
    group: "chat",
    defaultShortcut: "Ctrl+Shift+C",
    customizable: true,
  },
  {
    /** 《03-交互》§5.2 的原案：导出本来就在「对话」面板的每一行上，这里给它一颗键 */
    id: "export-session",
    label: "把当前对话导出成 Markdown",
    group: "chat",
    defaultShortcut: "Ctrl+Shift+E",
    customizable: true,
  },
  {
    /**
     * 停止生成。《03-交互》§5.2 给的就是 Esc——它与「有草稿时 Esc 清草稿」分层：
     * 草稿优先（输入框自己的局部约定），没草稿且正在生成才停，见 App.tsx 里那处判断。
     *
     * 可改，但录制器录不进裸 Esc（shortcutFromEvent 要求带修饰键），所以改掉之后要回到 Esc
     * 得走这一行的「恢复默认」。不做成不可改：想把它挪到带修饰键的组合上是合理诉求。
     */
    id: "stop-generation",
    label: "停止正在生成的回复",
    group: "chat",
    defaultShortcut: "Esc",
    customizable: true,
  },
  {
    id: "scroll-to-start",
    label: "滚到这段对话的开头",
    group: "chat",
    defaultShortcut: "Ctrl+Home",
    customizable: false,
    fixedReason: "固定不可改：输入框里的 Ctrl+Home 是「光标到开头」的原生行为，这条键必须跟着原样放行",
  },
  {
    id: "scroll-to-end",
    label: "滚到这段对话的结尾",
    group: "chat",
    defaultShortcut: "Ctrl+End",
    customizable: false,
    fixedReason: "固定不可改：输入框里的 Ctrl+End 是「光标到结尾」的原生行为，这条键必须跟着原样放行",
  },
  {
    /*
     * 审批中心。《03-交互》§5.4 的原案；与 Ctrl+3 是**两条命令**而不是一条带两个键，
     * 理由和 Ctrl+, 与 Ctrl+4 那对一样：能单独改掉其中一颗，另一颗保持原样。
     */
    id: "open-approvals-center",
    label: "跳到审批中心",
    group: "approval",
    defaultShortcut: "Ctrl+Shift+A",
    customizable: true,
  },
  {
    /**
     * 停止正在跑的任务。《03-交互》§5.4 给的是 Ctrl+.（任务详情里那颗停止键的键盘版）。
     *
     * 只有**恰好一条**在跑时直接停它；0 条或多条时打开任务中心——猜"用户想停哪一条"在
     * 多条同时跑的时候一定会猜错，猜错的代价是掐掉别的活儿。所以这条命令的行为在
     * 面板里说得清：一条就停，不然就把选择权交回去。
     */
    id: "stop-running-task",
    label: "停止正在跑的任务（有多条时打开任务中心）",
    group: "tasks",
    defaultShortcut: "Ctrl+.",
    customizable: true,
  },
];

const COMMAND_BY_ID: ReadonlyMap<string, KeyCommand> = new Map(
  KEY_COMMANDS.map((command) => [command.id, command]),
);

/**
 * 用户改过的键：命令 id → 写法（"Alt+,"）。
 *
 * 缺一条就是"这条用默认值"，而不是"这条没有键"。存成文本而不是结构体，
 * 是因为 localStorage 里写的必须是人能看懂、也能手改的东西——结构体存坏了反而难修。
 */
export type KeyOverrides = Readonly<Record<string, string>>;

/** 空覆盖表。常量而不是每次都 new：useSyncExternalStore 靠"没变就同引用"避免白重渲染 */
export const NO_OVERRIDES: KeyOverrides = {};

/** 只取用到的方法：单测传假实现，不必引 jsdom（与 lib/theme 的 ThemeStore 同口径） */
export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 同一个物理键：修饰键要全等，键名要全等（Ctrl+Shift+K 不是 Ctrl+K） */
function sameShortcut(a: Shortcut, b: Shortcut): boolean {
  return a.key === b.key && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift;
}

/**
 * 一条命令最终生效的键。
 *
 * 优先级：用户的（且合法）> 默认。两条退路都走 parseShortcut，所以"用户手抄了一个
 * 解析不了的写法"只会让这条命令退回默认，不影响别的命令——一条坏配置不该让全表的键失灵。
 */
function resolveOne(command: KeyCommand, overrides: KeyOverrides): Shortcut | null {
  // 不可改的命令无视覆盖值：手改过 localStorage 也不能让 App 里那两个固定键漂走
  const override = command.customizable ? overrides[command.id] : undefined;
  if (override !== undefined) {
    const parsed = parseShortcut(override);
    if (parsed !== null) return parsed;
  }
  return parseShortcut(command.defaultShortcut);
}

/**
 * 每条命令最终生效的键（command id → Shortcut | null）。
 *
 * 这里不要 platform：parseShortcut 那层已经把"主修饰键"抽象掉了（Ctrl / Mod / Meta 都折成
 * ctrl），平台差异只体现在**显示**（⌘K 还是 Ctrl+K，见 shortcutText）和**命中**（lib/keys 的
 * matches）两处。要塞一个没人读的参数进去，只会让下一个改这里的人猜它有什么用。
 */
export function resolveShortcuts(overrides: KeyOverrides): Readonly<Record<string, Shortcut | null>> {
  const resolved: Record<string, Shortcut | null> = {};
  for (const command of KEY_COMMANDS) resolved[command.id] = resolveOne(command, overrides);
  return resolved;
}

/** 单条命令的生效键。没有这条命令时 null */
export function shortcutOf(overrides: KeyOverrides, commandId: string): Shortcut | null {
  const command = COMMAND_BY_ID.get(commandId);
  return command === undefined ? null : resolveOne(command, overrides);
}

/**
 * 给人看的写法（Mac 是 ⌘K）。速查浮层、命令面板键帽、改键界面都读它，
 * 同一个键不会在三处写成三种样子。
 */
export function shortcutText(
  overrides: KeyOverrides,
  commandId: string,
  platform: Platform,
): string | null {
  const shortcut = shortcutOf(overrides, commandId);
  return shortcut === null ? null : formatShortcut(shortcut, platform);
}

/** 默认键的写法。"恢复默认"按钮的提示与冲突文案要用 */
export function defaultShortcutText(commandId: string, platform: Platform): string | null {
  const command = COMMAND_BY_ID.get(commandId);
  if (command === undefined) return null;
  const shortcut = parseShortcut(command.defaultShortcut);
  return shortcut === null ? null : formatShortcut(shortcut, platform);
}

/** 同一个键被两条命令占着。commandId 是想占的那条，otherId 是先占着的那条 */
export interface KeyConflict {
  readonly shortcut: Shortcut;
  readonly commandId: string;
  readonly otherId: string;
}

/**
 * 想给 commandId 用这个键，和谁撞了。
 *
 * 不可改的那几条也参与比较：它们的键是 App 直接监听的，让用户把某个命令设成 Ctrl+/
 * 只会得到"一次按键触发两件事"，比直接拒绝更难查。
 */
export function findConflict(
  overrides: KeyOverrides,
  commandId: string,
  shortcut: Shortcut | null,
): KeyConflict | null {
  if (shortcut === null) return null;
  for (const command of KEY_COMMANDS) {
    if (command.id === commandId) continue;
    const other = resolveOne(command, overrides);
    if (other !== null && sameShortcut(other, shortcut)) {
      return { shortcut, commandId, otherId: command.id };
    }
  }
  return null;
}

/** 整张表现存的冲突对（默认值之间没有冲突，只有手改过存储才可能出现） */
export function detectConflicts(overrides: KeyOverrides): readonly KeyConflict[] {
  const resolved = resolveShortcuts(overrides);
  const conflicts: KeyConflict[] = [];
  for (let i = 0; i < KEY_COMMANDS.length; i += 1) {
    const a = KEY_COMMANDS[i];
    if (a === undefined) continue;
    const first = resolved[a.id] ?? null;
    if (first === null) continue;
    for (let j = i + 1; j < KEY_COMMANDS.length; j += 1) {
      const b = KEY_COMMANDS[j];
      if (b === undefined) continue;
      const second = resolved[b.id] ?? null;
      if (second !== null && sameShortcut(first, second)) {
        conflicts.push({ shortcut: first, commandId: a.id, otherId: b.id });
      }
    }
  }
  return conflicts;
}

/**
 * 写一条覆盖的结果。
 *
 * conflict 与 locked 分开：前者要给用户看"被谁占了"并教他怎么办，
 * 后者是程序走错路（命令不存在或不可改），界面上根本不该出现这个按钮。
 */
export type OverrideResult =
  | { readonly ok: true; readonly overrides: KeyOverrides }
  | { readonly ok: false; readonly reason: "conflict"; readonly conflict: KeyConflict }
  | { readonly ok: false; readonly reason: "locked" };

/**
 * 写入一条覆盖（shortcut 为 null = 恢复默认）。
 *
 * 三条规则：
 * 1. **后注册者失败**：冲突就不写，把冲突对象返回给界面（设计文档的口径）；
 * 2. 和目标值等于默认值时直接删掉这条覆盖——"没有自定义"不该留下一条与默认相同的残留，
 *    否则存储里永远分不清"用户改过又改回来了"和"从来没改过"；
 * 3. 先把自己原来那条摘掉再查冲突：把 A 从 Ctrl+N 改成 Ctrl+K 时，
 *    A 原来占的 Ctrl+N 不能算作"和自己冲突"。
 */
export function setOverride(
  overrides: KeyOverrides,
  commandId: string,
  shortcut: Shortcut | null,
): OverrideResult {
  const command = COMMAND_BY_ID.get(commandId);
  if (command === undefined || !command.customizable) return { ok: false, reason: "locked" };

  const next: Record<string, string> = { ...overrides };
  delete next[commandId];
  if (shortcut === null) return { ok: true, overrides: next };

  // 存储里永远写 "Ctrl"（= 平台主修饰键）：同一份偏好搬到 Mac 上该是 ⌘ 而不是物理 Control
  const text = formatShortcut(shortcut, "other");
  const fallback = parseShortcut(command.defaultShortcut);
  if (fallback !== null && sameShortcut(fallback, shortcut)) return { ok: true, overrides: next };

  const conflict = findConflict(next, commandId, shortcut);
  if (conflict !== null) return { ok: false, reason: "conflict", conflict };
  next[commandId] = text;
  return { ok: true, overrides: next };
}

/**
 * 冲突文案。
 *
 * 带上"被谁占了"和用户手上的键：只说"这个键不能用"，用户会以为是自己按错了。
 */
export function describeConflict(conflict: KeyConflict, platform: Platform): string {
  const key = formatShortcut(conflict.shortcut, platform);
  const other = COMMAND_BY_ID.get(conflict.otherId);
  return `这个键（${key}）已经被「${other?.label ?? conflict.otherId}」占用，先把它改掉再来。`;
}

/**
 * 读覆盖表。
 *
 * 存储里什么都可能有：旧版本残留、手改错的字符串、被别的程序写坏的 JSON。
 * 一律"能用的留下、不能用的当没有"，绝不抛错——快捷键偏好不值得让界面起不来。
 * 顺带把冲突一起去掉：两条命令抢同一个键时保留注册表顺序靠前的那条（先到先得，
 * 与 setOverride 的口径一致），不然一次按键会触发两件事。
 */
export function readOverrides(store: KeyStore | null): KeyOverrides {
  if (store === null) return NO_OVERRIDES;
  let raw: string | null;
  try {
    raw = store.getItem(KEYMAP_STORAGE_KEY);
  } catch {
    // 隐私模式/存储被禁时 getItem 会抛（与 lib/theme 的 readKey 同口径）
    return NO_OVERRIDES;
  }
  if (raw === null) return NO_OVERRIDES;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NO_OVERRIDES;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return NO_OVERRIDES;
  const record = parsed as Record<string, unknown>;

  let result: KeyOverrides = NO_OVERRIDES;
  // 按注册表顺序折一遍，而不是按存储里的键序：结果与 JSON 里键的先后无关，可重放
  for (const command of KEY_COMMANDS) {
    const text = record[command.id];
    if (typeof text !== "string") continue;
    const shortcut = parseShortcut(text);
    if (shortcut === null) continue;
    const applied = setOverride(result, command.id, shortcut);
    if (applied.ok) result = applied.overrides;
  }
  return result;
}

/** 写覆盖表。空表直接删键：这样"hibot.keys 存在"始终等价于"用户确实改过" */
export function writeOverrides(store: KeyStore | null, overrides: KeyOverrides): void {
  if (store === null) return;
  try {
    if (Object.keys(overrides).length === 0) store.removeItem(KEYMAP_STORAGE_KEY);
    else store.setItem(KEYMAP_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // 写不进去只是这次改不生效，界面照常（重启后回到默认，好过让面板崩掉）
  }
}

// ---------- 模块级状态（给 React 的 useSyncExternalStore 用） ----------

const listeners = new Set<() => void>();
/** null = 还没读过。惰性初始化：main.tsx 不归本轮改，不能指望它在挂载前调 init */
let state: KeyOverrides | null = null;
/** undefined = 还没找过 localStorage（找过一次的结论要留住，包括"没有"） */
let store: KeyStore | null | undefined;

function runtimeStore(): KeyStore | null {
  if (store !== undefined) return store;
  try {
    // globalThis 而不是 window：单测跑在 node 环境里，没有 window 也不该让模块 import 就炸
    store = globalThis.localStorage ?? null;
  } catch {
    // 存储被禁时连读属性都会抛
    store = null;
  }
  return store;
}

export function getOverrides(): KeyOverrides {
  state ??= readOverrides(runtimeStore());
  return state;
}

export function subscribeOverrides(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function commit(next: KeyOverrides): void {
  state = next;
  writeOverrides(runtimeStore(), next);
  // 直接遍历 Set：订阅者在回调里退订时迭代器会跳过已删除项，不漏也不重
  for (const listener of listeners) listener();
}

/**
 * 别的窗口改了键 → 本窗口跟上（多窗口：ADR-0012）。
 *
 * storage 事件**只在别的窗口改动时触发**，同一个窗口写 localStorage 不会惊动自己，
 * 正好是"另一扇窗口改了 → 我这边跟着换键"要的那半。
 * 值没变也照样通知：跨窗口改键是低频动作，多一次重渲染比多一份深比较便宜，
 * 而漏一次通知的后果是"另一扇窗按着旧键"。
 */
export function syncKeymapFromStorage(
  source: KeyStore | null,
  event: { readonly key: string | null },
): void {
  // key 为 null = 整个存储被清空：重新读一遍（等于全部恢复默认）
  if (event.key !== null && event.key !== KEYMAP_STORAGE_KEY) return;
  state = readOverrides(source);
  for (const listener of listeners) listener();
}

// 模块是渲染器里的单例，加载一次就挂一次监听。node（单测）里没有 addEventListener，
// 可选调用让 import 不会炸。
globalThis.addEventListener?.("storage", (event) => {
  syncKeymapFromStorage(runtimeStore(), event);
});

/** 改一条命令的键（null = 恢复默认）。冲突/不可改时不写，把原因返回给界面说人话 */
export function applyOverride(commandId: string, shortcut: Shortcut | null): OverrideResult {
  const result = setOverride(getOverrides(), commandId, shortcut);
  if (!result.ok) return result;
  commit(result.overrides);
  return result;
}

/** 全部恢复默认：一次性清空，不留逐条的中间状态 */
export function resetAllOverrides(): void {
  commit(NO_OVERRIDES);
}

/**
 * 键盘事件 → 可存的写法（"Alt+,"）。
 *
 * 为什么不直接用 event.key 拼字符串：空格是 " "（解析器不认空白）、字母要给大写、
 * 而 Mac 上的主修饰键是 Meta 但存储里必须写 Ctrl（见 setOverride）。
 * 三种情况分开返回，界面才说得清"你还没按到键"和"这个组合不能用"。
 */
export type RecordResult =
  | { readonly ok: true; readonly text: string }
  /** 只按了修饰键：还在等真正的键，调用方不要报错也不要退出录制 */
  | { readonly ok: false; readonly reason: "wait" }
  /** 按了真键但组合不能当全局快捷键 */
  | { readonly ok: false; readonly reason: "needs-modifier" | "unsupported" };

const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Fn",
  "FnLock",
  "Hyper",
  "Meta",
  "NumLock",
  "OS",
  "ScrollLock",
  "Shift",
  "Super",
  "Symbol",
  "SymbolLock",
]);

export function shortcutFromEvent(event: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}): RecordResult {
  if (MODIFIER_KEYS.has(event.key)) return { ok: false, reason: "wait" };
  // 不带主修饰键的组合在输入框外会抢走普通打字；输入框内又根本不该生效。
  // 干脆不让注册，比"注册了但时灵时不灵"好（alt 单用也要放行：Alt+, 是常见写法）
  const primary = event.ctrlKey || event.metaKey;
  if (!primary && !event.altKey) return { ok: false, reason: "needs-modifier" };
  // "+" 是表里的分隔符，写不进写法里；空白键名解析器也不认
  const raw = event.key === " " ? "Space" : event.key;
  if (raw === "+" || raw.trim() === "") return { ok: false, reason: "unsupported" };

  const parts: string[] = [];
  if (primary) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(raw.length === 1 ? raw.toUpperCase() : raw);
  const text = parts.join("+");
  // 自己拼出来的东西也要过一遍解析器：拼错的话宁可在录制当场报"不支持"，
  // 也不要存进 localStorage 变成一个静默失效的键
  return parseShortcut(text) === null ? { ok: false, reason: "unsupported" } : { ok: true, text };
}
