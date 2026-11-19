import { resolve } from "node:path";

/**
 * 深链解析（HIB-148）：hibot://open/approvals | tasks | session/<id>。
 *
 * 这个文件**故意不 import electron**：解析是纯字符串活，能直接在 node 里跑单测；
 * 而 setAsDefaultProtocolClient、second-instance、窗口聚焦这些必须碰 Electron 的接线
 * 留在 main/index.ts（那里没法在单测里启动）。
 *
 * 深链是外部输入——任何人（网页、脚本、其它程序）都能构造一个 hibot:// 丢给系统。
 * 所以这里的原则是：不认识的协议、路径、超长串、带奇怪字符的 id 一律返回 null，
 * 绝不抛异常，也绝不做"猜他想干嘛"的宽松解析。
 */

/** 协议名。注册给系统（main/index.ts）与解析共用同一个常量 */
export const DEEP_LINK_PROTOCOL = "hibot";

/** 主进程 → 渲染器的通道名。preload 挂的就是这个名字 */
export const DEEP_LINK_CHANNEL = "hibot:deep-link";

/**
 * 长度上限。URL 本身有 2KB 级的常识上限，而我们的合法目标最长也就
 * "hibot://open/session/" + 一个 id。放宽到 512 是为了给将来的参数留余量，
 * 同时挡掉"用超长串把解析器拖住"的输入。
 */
export const MAX_DEEP_LINK_LENGTH = 512;

/**
 * 会话 id 的合法字符。
 *
 * 宿主的 id 是 16 进制时间戳 + UUID 尾巴（见 packages/store/src/ids.ts），
 * 只会出现 [0-9a-z-]；这里放宽到大小写、点、下划线与连字符，是为了不把将来
 * 换 id 方案的成本压在解析器上。反过来的重点是**排掉**：空白、斜杠、引号、
 * 尖括号、百分号编码后的怪东西——它们要么是路径穿越，要么是脚本片段。
 */
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

export type DeepLinkTarget =
  | { kind: "approvals" }
  | { kind: "tasks" }
  | { kind: "session"; sessionId: string };

/** 百分号编码解不开（"hibot://open/session/%E0%A4%A"）就整条无效 */
function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * 解析一条深链。无效返回 null —— 不抛。
 *
 * 只认 hibot://open/... 这一种写法：hibot:open/...（没有双斜杠）在 URL 里是"不透明路径"，
 * 同样的意思有两种写法就要维护两套兼容，而没有任何地方会这么发它。
 */
export function parseDeepLink(raw: unknown): DeepLinkTarget | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "" || text.length > MAX_DEEP_LINK_LENGTH) return null;

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }

  // 协议大小写不敏感（RFC 3986），但 host 之外的部分照原样比较：我们不接受 /Approvals
  if (url.protocol.toLowerCase() !== `${DEEP_LINK_PROTOCOL}:`) return null;
  if (url.host.toLowerCase() !== "open") return null;

  const segments: string[] = [];
  for (const part of url.pathname.split("/")) {
    if (part === "") continue; // 连续斜杠与首尾斜杠都当分隔符
    const decoded = decode(part);
    if (decoded === null) return null;
    segments.push(decoded);
  }

  const [head, second] = segments;
  if (segments.length === 1 && head === "approvals") return { kind: "approvals" };
  if (segments.length === 1 && head === "tasks") return { kind: "tasks" };
  if (segments.length === 2 && head === "session" && second !== undefined && SESSION_ID.test(second)) {
    return { kind: "session", sessionId: second };
  }
  // 多余的分段（hibot://open/approvals/extra）、未知路径、空 id 全部无效
  return null;
}

/**
 * 注册给系统的那条命令（协议注册的验收缺口）。
 *
 * 纯函数，值由调用方传进来：main/index.ts 传 process 上那几个字段，--print-protocol 直接把它
 * 打印给人和自动化看。**打印的和真正注册的必须是同一份计算结果**——两处各算一遍，
 * 迟早会给用户一条"看着对、实际没用"的命令。
 *
 * 未打包时（process.defaultApp）必须把应用入口一起交给系统：只登记协议名的话，系统会去
 * 启动一个裸的 electron.exe，它不知道要跑哪个应用（Electron 文档明确要求分开处理）。
 * 打包版由安装器把 exe 写进注册表，系统直接把 URL 交给它，没有额外参数。
 */
export interface ProtocolRegistration {
  /** 协议名，不带冒号 */
  protocol: string;
  /** 系统该启动的可执行文件 */
  executable: string;
  /** 交给它的参数；URL 由系统追加在最后（Windows 注册表里是 "%1"） */
  args: string[];
}

export function describeRegistration(input: {
  /** process.defaultApp：开发版（electron + 应用目录）为 true */
  defaultApp: boolean;
  /** process.execPath */
  execPath: string;
  /** 应用入口 process.argv[1]；打包版没有它 */
  entry?: string | undefined;
}): ProtocolRegistration {
  // resolve：相对入口交给系统就失效了（系统的工作目录与服务启动时的不同）
  const args = input.defaultApp && input.entry !== undefined ? [resolve(input.entry)] : [];
  return { protocol: DEEP_LINK_PROTOCOL, executable: input.execPath, args };
}

/**
 * 从一段 argv 里找出深链。
 *
 * 首启（系统直接带 URL 启动）与 second-instance（已有实例收到新参数）都是这条路径：
 * 参数表里混着 --user-data-dir=... 之类的开关，只挑 hibot: 开头的去解析。
 * 第一条能解析成功的就用——一条命令里带两个 URL 是无意义的输入，不值得为此报错。
 */
export function findDeepLink(argv: readonly string[]): DeepLinkTarget | null {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    if (!arg.toLowerCase().startsWith(`${DEEP_LINK_PROTOCOL}:`)) continue;
    const target = parseDeepLink(arg);
    if (target !== null) return target;
  }
  return null;
}
