import { z } from "zod";

/**
 * 屏幕读取的纯逻辑：敏感窗口判定、控件树格式化、子进程输出解析。
 *
 * 这里不碰子进程、也不碰 UIA——"哪些窗口不能看"与"这棵树怎么讲给模型听"
 * 两条规则因此能在 node 里直接单测：不用开 Windows 桌面、不用真的启动一个应用。
 *
 * 为什么要读屏幕控件树而不是截图：截图只有多模态模型能消费，而这一版的模型
 * 通道是纯文本。可访问性树（UIA）本身就是文本，标准控件（资源管理器、Excel、
 * 钉钉、浏览器）都能拿到按钮名、输入框内容和坐标，模型照着名字决定下一步
 * 该点哪里，**一次多模态调用都不用花**（ADR-0009「UIA 优先，截图兜底」）。
 */

/** 屏幕绝对坐标（物理像素，左上角为原点，多显示器时可能是负数）。 */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** list_windows 的一个结果：一个可见的顶层窗口。 */
export interface WindowInfo {
  title: string;
  /** 进程名（拿不到时是空串：系统进程可能拒绝查询） */
  process: string;
  pid: number;
  rect: ScreenRect;
}

/** 控件树里的一个节点。 */
export interface ScreenNode {
  /** UIA 控件类型，已去掉 `ControlType.` 前缀（Button / Edit / ListItem …） */
  type: string;
  /** 控件上显示的文字或可访问名；空串表示没有名字 */
  name: string;
  /** 输入框/文本块当前的值；空串表示没有 */
  value: string;
  rect: ScreenRect;
  /** 0 = 窗口本身 */
  depth: number;
  /** 能点击（有 Invoke 或 SelectionItem 模式） */
  clickable: boolean;
  /** 能输入（有可写的 Value 模式） */
  editable: boolean;
  /** 滚出可视区域 / 被遮挡 */
  offscreen: boolean;
  /** 灰掉的（点不动） */
  disabled: boolean;
}

/**
 * 不许读的窗口。
 *
 * 判据只有窗口标题与进程名两个，故意朴素：拿到窗口句柄之后多探一层
 * （比如读控件内容来判类型）等于先偷看再决定要不要看。
 *
 * 方向一律从严：误伤一个"银行项目文档.docx"只是让模型看不见它，
 * 而漏掉一个密码框就是把用户的密钥送进了模型上下文。
 */
const SENSITIVE_WINDOWS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:1password|bitwarden|keepass|lastpass|dashlane|nordpass|enpass|roboform|keeper)/iu, "密码管理器"],
  [/(?:密码|口令|password|passphrase).*(?:管理|库|vault)|(?:管理|库|vault).*(?:密码|口令)/iu, "密码管理器"],
  [/(?:凭据管理器|credential manager)/iu, "系统凭据"],
  [/(?:用户账户控制|user account control|uac)/iu, "系统提权弹窗"],
  [/(?:网上银行|网银|手机银行|个人银行|企业银行)/iu, "银行"],
  [/(?:支付宝|微信支付|paypal|stripe|收款码|转账|支付密码)/iu, "支付"],
  [/(?:private key|ssh key|id_rsa|\.pem\b|\.pfx\b)/iu, "密钥文件"],
];

/**
 * 这个窗口能不能读。能读返回 null，不能读返回给用户看的原因。
 *
 * 原因要写清"哪一类"而不是"命中了一条规则"：用户看到「这是密码管理器窗口，
 * 不读取」才知道该换个窗口，而不是以为工具坏了。
 */
export function sensitiveReason(win: { title: string; process: string }): string | null {
  const haystack = `${win.title}\n${win.process}`;
  for (const [pattern, label] of SENSITIVE_WINDOWS) {
    if (pattern.test(haystack)) return label;
  }
  return null;
}

/** 子进程输出没法解析。绝不降级成空结果——"界面上什么都没有"是会骗人的谎。 */
export class ScreenParseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ScreenParseError";
  }
}

const WindowRaw = z.object({
  name: z.string(),
  cls: z.string().optional(),
  proc: z.string().optional(),
  pid: z.number(),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
});

const NodeRaw = z.object({
  t: z.string(),
  n: z.string().optional(),
  v: z.string().optional(),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  d: z.number(),
  k: z.boolean().optional(),
  e: z.boolean().optional(),
  o: z.boolean().optional(),
  dis: z.boolean().optional(),
});

/**
 * PowerShell 的 `ConvertTo-Json` 在只有一项时会退化成对象而不是数组，
 * 这里统一兜住：单对象包成单元素数组，空输出当成空数组（"没有可见窗口"是真话）。
 */
function asArray(raw: string, what: string): unknown[] {
  const text = raw.trim();
  if (text === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ScreenParseError(`读${what}失败：子进程返回的不是 JSON`, { cause: error });
  }
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === "object") return [value];
  throw new ScreenParseError(`读${what}失败：返回结构不对`);
}

/** 解析 list_windows 的子进程输出。 */
export function parseWindowList(raw: string): WindowInfo[] {
  return asArray(raw, "窗口列表").map((entry) => {
    const parsed = WindowRaw.safeParse(entry);
    if (!parsed.success) throw new ScreenParseError("读窗口列表失败：有一项结构不对");
    const r = parsed.data;
    return {
      title: r.name,
      process: r.proc ?? "",
      pid: r.pid,
      rect: { x: r.x, y: r.y, width: r.w, height: r.h },
    };
  });
}

/**
 * read_ui_tree 的完整结果：窗口自身的信息 + 控件树。
 *
 * 窗口标题跟着控件树一起回来，是为了**在把任何节点交给模型之前**先判一次
 * 「这是不是密码管理器」。判定只用到标题与进程名这两样在 UIA 里本来就公开的东西，
 * 节点留在我们自己的进程里、不出现在模型上下文里就已经达到了安全目标。
 */
export interface ScreenCapture {
  title: string;
  process: string;
  nodes: ScreenNode[];
  /**
   * true = 这棵树不是 UIA 读到的，是旧版无障碍接口（MSAA）读到的。
   *
   * 为什么要单独标出来：UIA 与 MSAA 对同一个控件给出的**类型名与能力**并不完全一致
   * （MSAA 只有角色码，没有 Value/Invoke 那种模式），而模型要靠这些字决定下一步。
   * 界面上也得说清"这是退路读到的"，否则用户会以为 UIA 一直好用。
   */
  msaa: boolean;
}

/**
 * 字段全可选：读不到窗口时脚本回的是 `{ok:false, reason:'nowindow'}`，
 * 没有 title 也没有 nodes。让解析器在这里宽容，"怎么说人话"交给调用方——
 * 按"结构不对"把它当解析失败，用户会看到一句「读界面失败」，而真相只是没找到窗口。
 */
const CaptureRaw = z.object({
  ok: z.boolean().optional(),
  reason: z.string().optional(),
  title: z.string().optional(),
  proc: z.string().optional(),
  nodes: z.array(NodeRaw).optional(),
  /**
   * old 宿主没有这个字段：缺省就是"UIA 读的"。
   *
   * nullish 而不是 optional：PowerShell 的 ConvertTo-Json 在一些取值下会写出 null，
   * 那不是"类型不对"，是"这个字段没有值"。类型真不对（字符串之类）仍然要抛。
   */
  msaa: z.boolean().nullish(),
});

/** 解析 read_ui_tree 的子进程输出。 */
export function parseScreenCapture(raw: string): ScreenCapture {
  const text = raw.trim();
  if (text === "") throw new ScreenParseError("读界面失败：子进程没有返回任何内容");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ScreenParseError("读界面失败：子进程返回的不是 JSON", { cause: error });
  }
  const parsed = CaptureRaw.safeParse(value);
  if (!parsed.success) throw new ScreenParseError("读界面失败：返回结构不对");
  return {
    title: parsed.data.title ?? "",
    process: parsed.data.proc ?? "",
    msaa: parsed.data.msaa === true,
    nodes: (parsed.data.nodes ?? []).map((n) => ({
      type: n.t,
      name: n.n ?? "",
      value: n.v ?? "",
      rect: { x: n.x, y: n.y, width: n.w, height: n.h },
      depth: n.d,
      clickable: n.k === true,
      editable: n.e === true,
      offscreen: n.o === true,
      disabled: n.dis === true,
    })),
  };
}

/** 控件上的一小段文字最多显示多少码点：输入框里有整篇文档时不该把上下文吃了 */
const MAX_INLINE_TEXT = 60;

/**
 * 双向文本控制符（LRM / RLM / 零宽空格 / BOM 那一族）。
 *
 * Windows 的资源管理器给日期列的值是 `‎2026/‎8/‎27`——中间那些 `U+200E` 是给
 * 阿拉伯语系排版用的方向标记，在终端里看不见、对模型判断也没有任何信息量，
 * 但它们照样占 token。真机读出来的第一份树里几乎每个日期都带着两个。
 */
const INVISIBLE_MARKS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** 按码点截断，不切半个 emoji / 代理对。 */
function clip(text: string, limit = MAX_INLINE_TEXT): string {
  const cleaned = text.replace(INVISIBLE_MARKS, "").replace(/\s+/gu, " ").trim();
  const chars = [...cleaned];
  if (chars.length <= limit) return cleaned;
  return `${chars.slice(0, limit).join("")}…`;
}

function centerOf(rect: ScreenRect): { cx: number; cy: number } {
  return { cx: Math.round(rect.x + rect.width / 2), cy: Math.round(rect.y + rect.height / 2) };
}

function rectText(rect: ScreenRect): string {
  return `${Math.round(rect.width)}x${Math.round(rect.height)}`;
}

/**
 * 窗口列表讲给模型听。
 *
 * 坐标给的是**左上角**而不是中心：列窗口是为了"挑一个去读"，不是去点它；
 * 而读到控件之后每一行都给中心点，那才是能点的位置。
 */
export function renderWindowList(windows: readonly WindowInfo[]): string {
  if (windows.length === 0) return "屏幕上没有可见的窗口。";
  return windows
    .map((win) => {
      const proc = win.process === "" ? "" : ` · ${win.process}`;
      return `- 「${clip(win.title, 80)}」${proc} · pid ${win.pid} · 左上 (${win.rect.x},${win.rect.y}) ${rectText(win.rect)}`;
    })
    .join("\n");
}

/**
 * 控件树讲给模型听。
 *
 * 每一行给**中心点坐标**：模型下一步要"点这个按钮"，它需要的就是一个能直接用的点，
 * 而不是左上角加宽高再自己算。
 */
export function renderScreenTree(nodes: readonly ScreenNode[]): string {
  if (nodes.length === 0) return "这个窗口没有可访问的控件。";
  const lines = nodes.map((node) => {
    const indent = "  ".repeat(Math.max(0, node.depth));
    const name = node.name.trim() === "" ? "" : `「${clip(node.name)}」`;
    /**
     * 值与名字一样时只写一次。资源管理器的列表项就是这样：名字是「appcompat」，
     * 值也是「appcompat」——写两遍既不增加信息，还让一整行长出十几个字符，
     * 而模型是靠这一行去决定"点不点它"的。
     */
    const value =
      node.value.trim() === "" || node.value.trim() === node.name.trim() ? "" : `=${clip(node.value)}`;
    const { cx, cy } = centerOf(node.rect);
    const flags: string[] = [];
    if (node.clickable) flags.push("可点");
    if (node.editable) flags.push("可输入");
    if (node.disabled) flags.push("灰");
    if (node.offscreen) flags.push("离屏");
    const tail = flags.length === 0 ? "" : ` · ${flags.join("/")}`;
    return `${indent}${node.type}${name}${value} @(${cx},${cy}) ${rectText(node.rect)}${tail}`;
  });
  return lines.join("\n");
}

/**
 * 一次 read_ui_tree 的结果够不够"像个真界面"。
 *
 * Windows 的可访问性树里，一个真实应用窗口**不可能**只有十几个控件；
 * Chromium 系（浏览器、Electron 应用）在没人请求无障碍信息时只暴露窗口边框，
 * 实测 HiBot 自己的窗口首读 **14** 个节点、等 400ms 再读变成 **376** 个——
 * 差的那 360 个就是整棵 DOM 树。所以节点数明显偏少时要等一次再读，
 * 判据放在这里而不是子进程里：子进程不知道"多少算少"，那是产品判断。
 */
/**
 * 这棵树是退路读来的，要说清"它是退路"。
 *
 * UIA 在经典界面（WinForms / 老 MFC 对话框）上只给 `Pane` + 零模式：名字对、点不动。
 * 那种情况下我们退到旧版无障碍接口（MSAA），读出来的东西能用，但**信息更粗**——只有一层、
 * 类型名是角色码翻译的、没有"灰"/"离屏"。不说清，模型会以为这份树和别的窗口一样细，
 * 用户也会以为 UIA 一直好用。
 */
export function legacyTreeNote(msaa: boolean): string {
  if (!msaa) return "";
  return "（这个窗口是经典界面：UIA 没给出可操作的控件，下面的列表来自旧版无障碍接口 MSAA——只有一层、类型名更粗，但「可点」「可输入」是真的能用的）";
}

export const SPARSE_TREE_THRESHOLD = 20;

export function looksSparseTree(nodes: readonly ScreenNode[]): boolean {
  return nodes.length > 0 && nodes.length < SPARSE_TREE_THRESHOLD;
}
