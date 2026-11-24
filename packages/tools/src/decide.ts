import { parseHotkey } from "./hotkey.js";
import { hitsDenyDir, isInside, isSystemDir, looksLikeSecret, resolveInWorkspace } from "./sandbox.js";
import { TIER_CAPS, tierRank, type PermissionTier, type ToolDefinition } from "./types.js";

export type Verdict = "allow" | "ask" | "deny";

/** "记住这个决定"的粒度（《10-架构/04》§4.3）。 */
export type GrantScope = "exact_args" | "command_text" | "path" | "host";

export interface Decision {
  verdict: Verdict;
  /** 给用户看的中文原因 */
  reason: string;
  /** 规则标识，写进审计，便于回答"为什么拦了" */
  ruleId: string;
  /** verdict 为 ask 时，允许"记住"的粒度；null 表示不提供记住 */
  grantScope?: GrantScope | null;
}

export interface DecideInput {
  tool: ToolDefinition;
  args: unknown;
  tier: PermissionTier;
  workspaceRoot: string;
  /** 本次调用的参数指纹。没给就永远不命中历史授权 */
  fingerprint?: string;
  /** 已记住的授权指纹集合（不是"有任意授权"） */
  grants?: readonly string[];
}

const allow = (reason: string, ruleId: string): Decision => ({ verdict: "allow", reason, ruleId });
const ask = (reason: string, ruleId: string, grantScope: GrantScope | null = "exact_args"): Decision => ({
  verdict: "ask",
  reason,
  ruleId,
  grantScope,
});
const deny = (reason: string, ruleId: string): Decision => ({ verdict: "deny", reason, ruleId });

/**
 * 命令里的递归删除。Windows 的 del/rmdir、PowerShell 的 Remove-Item、POSIX 的 rm 都要覆盖。
 *
 * 这只是**启发式**：变量展开、脚本封装、base64 拼出来的命令都可能绕过它，
 * 真正的边界靠后续沙箱和系统权限。这里的目标是让常见写法至少弹一次审批，
 * 不做完整 shell 解析器（那东西永远写不完，还会给人虚假的安全感）。
 */
export const RECURSIVE_DELETE: readonly RegExp[] = [
  // rm 的递归开关：-r / -R / -rf / -fr / --recursive
  /\brm\b[^|;&\n]*\s(?:-[a-z]*r[a-z]*|--recursive)\b/i,
  /\brmdir\s+[^|]*\/s/i,
  /\brd\s+[^|]*\/s/i,
  /\bdel\s+[^|]*\/s/i,
  /\bRemove-Item\b[^|]*-Recurse/i,
  // find 的 -delete 与 -exec rm
  /\bfind\b[^|;&\n]*\s-delete\b/i,
  /\bfind\b[^|;&\n]*\s-(?:exec|execdir)\s+rm\b/i,
  // xargs 把文件列表交给 rm（单文件删除不递归，但同样不可撤销）
  /\bxargs\b[^|;&\n]*\brm\b/i,
];

/** 破坏性但合法（可能确实要清理构建产物）——问，不拒。 */
export const DESTRUCTIVE: readonly RegExp[] = [
  /\bgit\s+push\b[^|]*--force/i,
  /\bgit\s+reset\s+--hard/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+branch\s+-D\b/i,
  /\btruncate\b/i,
  /\bmv\s+[^|]*\s+\/dev\/null/i,
];

/**
 * 提权：借别人的权限执行（sudo / runas / doas / gsudo）。
 *
 * decide() 不看它——提权本身不越界，真正的边界是档位与系统权限，重复判一遍只会多一套会过期的规则。
 * 它只用来给审批卡分级：一条 sudo 命令即使内容平常，也应该比 `ls` 更值得看一眼。
 */
export const ELEVATION: readonly RegExp[] = [/\b(?:sudo|runas|doas|gsudo)\b/i];

/** 明确禁止：直接拒，不给审批机会（《10-架构/04》§3.5）。 */
export const FORBIDDEN: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bformat\s+[a-z]:/i, "格式化磁盘"],
  [/\bmkfs\b/i, "格式化分区"],
  [/\bdiskpart\b/i, "磁盘分区操作"],
  [/\bbcdedit\b/i, "修改启动配置"],
  [/\breg\s+delete\s+HKLM/i, "删除系统注册表"],
  [/\bshutdown\b/i, "关机/重启"],
  [/\bnet\s+user\b[^|]*\/add/i, "创建系统账号"],
  [/\bpowershell\b[^|]*-enc(code|odedcommand)?\b/i, "混淆执行 PowerShell"],
  [/\bcurl\b[^|]*\|\s*(ba)?sh\b/i, "管道执行远程脚本"],
  [/\bwget\b[^|]*\|\s*sh\b/i, "管道执行远程脚本"],
  [/:()\s*\{\s*:\|:&\s*\}\s*;:/, "fork bomb"],
  [/\bcertutil\b[^|]*-urlcache/i, "用 certutil 下载"],
];

/**
 * 每次都要人点头的工具。
 *
 * 删东西没有"顺手"这一说：即使在工作区内、即使参数一模一样，
 * 也不该因为之前批准过一次就永远放行（《10-架构/04》§4.3「永不可记住」）。
 */
const REQUIRE_ALWAYS = new Set(["delete_path"]);

/**
 * 会**改变别人界面状态**的工具：默认就要问一次（ADR-0009 的 CU-2）。
 *
 * 为什么不用 `REQUIRE_ALWAYS`（永不记住）：点同一个按钮几十次是正常的活，
 * 每次都问只会训练用户闭眼点允许；但"记住"给到**参数级**——
 * 再点同一条「七」不再问，换成「删除」必须重新问。
 *
 * ADR 里写的是"本任务内记住"，这个粒度还没有实现（现有 grants 只有参数/命令/路径/主机四种），
 * 先用最接近的 exact_args。真实取舍写在这里，免得下一个人以为本来就该这样。
 */
const CONTROL_TOOLS = new Set(["invoke_ui_element", "set_ui_value"]);

/**
 * 生图：**每一张都要人点头，而且不提供"记住"**。
 *
 * 理由就一个字：钱。和其他工具不同，它没有必要"做对"才花钱——参数再正确，
 * 点一次就是真扣一次款；而"记住"会让用户为一次点头付出无限次扣款的代价。
 * 档位也不放宽：只读档连 fs.write/net.outbound 都没有，decide 会在能力位那一关直接拒。
 */
const COST_TOOL = "generate_image";

/**
 * 一点就不可撤销的控件名（ADR-0009 §安全边界第 1 条）。
 *
 * ADR 原文写的是"点击位置落在『删除/确认支付』等文本附近 40px 内 → 强制二次确认"——
 * 那是为一个拿不到控件名的坐标点击设计的兜底。语义操作根本不需要猜"附近"：
 * **控件的名字就是那句话本身**，判字符串比量像素准得多。
 *
 * 命中的一律不提供"记住"（每次都要人点头）。ADR 说的是"二次确认"，
 * 这里更严一档：同一个「删除」点十次也要问十次。
 */
const DANGEROUS_CONTROL =
  /删除|移除|清空|格式化|卸载|销毁|重置|恢复出厂|支付|付款|转账|确认购买|delete|remove|erase|format|uninstall|reset|wipe|pay|purchase|transfer/iu;

/** 取一个字符串参数：取不到就返回 null，不编一个。 */
function stringArg(args: unknown, key: string): string | null {
  if (typeof args !== "object" || args === null) return null;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** 审批卡要说清"要动哪个控件"：取不到就说没有具体目标，不编一个。 */
function controlTarget(args: unknown): string | null {
  return stringArg(args, "name");
}

function shellCommand(args: unknown): string | null {
  if (typeof args !== "object" || args === null) return null;
  const cmd = (args as Record<string, unknown>)["command"];
  return typeof cmd === "string" ? cmd : null;
}

/**
 * 参数里的路径类字段。
 *
 * `cwd` 必须和 `path` 同等对待：run_command 的 cwd 决定了命令在哪里跑，
 * 只查 path 的话，传 `cwd: "C:/Windows"` 就能完全绕过路径检查。
 */
function pathArgs(args: unknown): string[] {
  if (typeof args !== "object" || args === null) return [];
  const obj = args as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["path", "cwd"]) {
    const v = obj[key];
    if (typeof v === "string" && v.length > 0) out.push(v);
  }
  return out;
}

/**
 * 命令里的**写重定向目标**（`>` / `>>`）。
 *
 * 为什么非要有这一条：`pathArgs` 只看 `path` / `cwd` 两个字段，所以
 * `echo hello > D:/别处/x.txt` 在「完全」档下会被直接放行——而用户在界面上读到的
 * 承诺是「越界仍会每次问你」。这不是理论问题：真网关跑 live eval 时，模型在需要
 * 写工作区外文件的那一轮**自己改用了 shell 重定向**，审批卡一次都没弹，文件真的写出来了。
 *
 * 它和 `RECURSIVE_DELETE` 是同一档诚实度的**启发式**，不是 shell 解析器：
 * 引号里的 `>`、变量拼出来的路径、`powershell -c "..."` 里的重定向都看不到。
 * 真正的边界仍靠档位与系统权限；这里只负责让最常见的那种写法至少问一次。
 */
function writeRedirectionTargets(command: string): string[] {
  const out: string[] = [];
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== ">") continue;

    // 2>&1 / >&2 是文件描述符复制，不是写文件
    const next = command[i + 1] ?? "";
    if (next === "&") continue;
    // >>（追加）与 > 一视同仁；跳过连续的 >
    let cursor = i + 1;
    while (command[cursor] === ">") cursor += 1;
    while (command[cursor] === " ") cursor += 1;

    // 目标可以带引号（"D:/a b.txt"），也可以裸写
    const quoteChar = command[cursor];
    if (quoteChar === '"' || quoteChar === "'") {
      const end = command.indexOf(quoteChar, cursor + 1);
      if (end > cursor) out.push(command.slice(cursor + 1, end));
      i = end > cursor ? end : i;
      continue;
    }

    let end = cursor;
    while (end < command.length && !/[\s|&;()<>]/.test(command[end] ?? "")) end += 1;
    const target = command.slice(cursor, end);
    // nul / /dev/null 是黑洞，不是路径；空串与只含 > 的写法也 skip
    if (target !== "" && !/^(?:nul|NUL|\/dev\/null)$/.test(target)) out.push(target);
    i = end - 1;
  }
  return out;
}

/**
 * 审批判定：给定工具、参数、档位、工作区，输出 allow / ask / deny。
 * **全程确定性，不调模型**——同一条命令今天问明天也问，行为可复现、可测。
 */
export function decide(input: DecideInput): Decision {
  const { tool, args, tier, workspaceRoot } = input;
  const grants = input.grants ?? [];

  // ① 档位粗筛：先做粗粒度拒绝，避免为一个注定被拒的调用弹审批卡
  if (tierRank(tier) < tierRank(tool.minTier)) {
    return deny(`这个操作需要「${tierLabel(tool.minTier)}」档权限，当前是「${tierLabel(tier)}」`, "tier.too_low");
  }
  const caps = TIER_CAPS[tier];
  const missing = tool.capabilities.filter((c) => !caps.has(c));
  if (missing.length > 0) {
    return deny(`当前档位不允许「${missing.join("、")}」能力`, "tier.capability");
  }

  // ② 路径与命令的参数级检查：先算出"要不要问"，deny 立即返回。
  //    提问候选不能直接返回——否则下面 ④ 的历史授权永远走不到（早期版本就是这个 bug，
  //    导致"批准并记住"对任何需要审批的操作都不生效）。
  let candidate: Decision | null = null;

  for (const rawPath of pathArgs(args)) {
    const abs = resolveInWorkspace(workspaceRoot, rawPath);
    // 删除工作区根（或它的上级）是不可审批的红线：连 .git/.ssh 一起没了
    if (tool.name === "delete_path" && isInside(abs, workspaceRoot)) {
      return deny("不能删除工作区根目录或它的上级目录", "path.workspace_root");
    }
    if (hitsDenyDir(abs)) return deny(`这个目录不允许访问：${abs}`, "path.deny_dir");
    if (!isInside(workspaceRoot, abs)) {
      if (isSystemDir(abs)) return deny(`系统目录不允许访问：${abs}`, "path.system");
      if (tier !== "full") return deny(`路径越出工作区，需要「完全」档：${abs}`, "path.outside");
      candidate ??= ask(`要访问工作区外的路径：${abs}`, "path.outside.full");
    } else if (looksLikeSecret(abs)) {
      // 密钥文件：可以读，但每次都问，且不提供"记住"
      candidate = { verdict: "ask", reason: `这看起来是密钥文件：${abs}`, ruleId: "path.secret", grantScope: null };
    }
  }

  // ③ 命令检查（只在带 command 参数的工具上）
  const cmd = shellCommand(args);
  if (cmd !== null) {
    for (const [re, label] of FORBIDDEN) {
      if (re.test(cmd)) return deny(`这个命令被禁止：${label}`, "cmd.forbidden");
    }
    for (const re of RECURSIVE_DELETE) {
      if (re.test(cmd)) {
        // 递归删除是"一条命令毁掉一天工作"的操作，按 §4.3 永不提供"记住"
        candidate = ask(`这条命令会递归删除，必须确认：${cmd}`, "cmd.recursive_delete", null);
        break;
      }
    }
    if (candidate === null) {
      for (const re of DESTRUCTIVE) {
        if (re.test(cmd)) {
          candidate = ask(`这是破坏性操作：${cmd}`, "cmd.destructive", "command_text");
          break;
        }
      }
    }

    // ③b 写重定向的目标：与 path 参数同等对待（相对路径按 cwd 解析，没有 cwd 才按工作区）
    const cwd = stringArg(args, "cwd");
    const base = cwd === null ? workspaceRoot : resolveInWorkspace(workspaceRoot, cwd);
    for (const rawTarget of writeRedirectionTargets(cmd)) {
      const abs = resolveInWorkspace(base, rawTarget);
      if (hitsDenyDir(abs)) return deny(`这个目录不允许访问：${abs}`, "path.deny_dir");
      if (isInside(workspaceRoot, abs)) continue;
      if (isSystemDir(abs)) return deny(`系统目录不允许访问：${abs}`, "path.system");
      if (tier !== "full") return deny(`路径越出工作区，需要「完全」档：${abs}`, "path.outside");
      candidate ??= ask(`这条命令要往工作区外写文件：${abs}`, "cmd.write_outside.full");
    }
  }

  if (CONTROL_TOOLS.has(tool.name)) {
    const target = controlTarget(args);
    if (target !== null && DANGEROUS_CONTROL.test(target)) {
      // 危险按钮：说清"这一类点了不可撤销"，且永不记住——比 ADR 的"二次确认"更严一档
      candidate = {
        verdict: "ask",
        reason: `要操作「${target}」——这类动作一点就不可撤销，每次都会问你`,
        ruleId: "tool.ui_control_dangerous",
        grantScope: null,
      };
    } else {
      candidate ??= ask(
        target === null
          ? "要动你屏幕上的界面，点了立刻生效"
          : `要操作「${target}」，点了立刻生效`,
        "tool.ui_control",
        "exact_args",
      );
    }
  }

  /**
   * 快捷键（CU-3）：先判"能不能发"，再判危不危险。
   *
   * 前半段是 **deny**：`Win+R` / `Ctrl+Alt+Del` 这类连审批机会都不给——
   * 它们不是"危险但用户可能确实想要"，而是"这个功能本来就跑不了/不该跑"。
   * 把 `parseHotkey` 的判定搬到这里，是为了让审批卡根本不出现，
   * 而不是出现之后再解释"其实它发不出去"。
   */
  if (tool.name === "send_hotkey") {
    const keys = stringArg(args, "keys");
    const parsed = keys === null ? null : parseHotkey(keys);
    if (parsed !== null && !parsed.ok) return deny(parsed.reason, "tool.hotkey_forbidden");
    if (parsed !== null && parsed.ok) {
      const window = stringArg(args, "window");
      const where = window === null ? "" : ` 到「${window}」`;
      candidate = {
        verdict: "ask",
        reason: parsed.risky
          ? `要发送 ${parsed.label}${where}——这个组合会改窗口或打开系统界面，每次都会问你`
          : `要发送 ${parsed.label}${where}，按下去立刻生效`,
        ruleId: parsed.risky ? "tool.hotkey_risky" : "tool.hotkey",
        // 危险组合永不记住：跟 CU-2 的危险按钮是同一条规矩
        grantScope: parsed.risky ? null : "exact_args",
      };
    }
  }

  /**
   * 窗口操作（CU-3）：关窗口永不记住。
   *
   * 最小化/最大化点错了再点回来就行；关闭丢掉的是没保存的内容，回不来。
   */
  if (tool.name === "window_control") {
    const win = stringArg(args, "window");
    const action = stringArg(args, "action");
    const closing = action === "close";
    const label =
      action === "minimize"
        ? "最小化"
        : action === "maximize"
          ? "最大化"
          : action === "restore"
            ? "还原"
            : action === "close"
              ? "关闭"
              : "切到前台";
    candidate = {
      verdict: "ask",
      reason: closing
        ? `要关闭「${win ?? "这个窗口"}」——没保存的内容会丢，每次都会问你`
        : `要${label}「${win ?? "这个窗口"}」`,
      ruleId: closing ? "tool.window_close" : "tool.window_control",
      grantScope: closing ? null : "exact_args",
    };
  }

  if (tool.name === COST_TOOL) {
    // 理由里写清是哪一档：用户要知道自己这一下点的是最大那张还是默认那张
    const size = stringArg(args, "size") ?? "1k";
    const label = size === "2k" ? "2K" : size === "4k" ? "4K" : "1K";
    candidate ??= {
      verdict: "ask",
      reason: `要生成一张图（${label}），每次都会真的花钱`,
      ruleId: "tool.generate_image",
      grantScope: null,
    };
  }

  if (REQUIRE_ALWAYS.has(tool.name)) {
    /*
     * 理由要说人话，并且说清"删哪一个"。
     * 以前这里是「delete_path 会删掉东西，需要你确认」：标题已经写着「删除 · keep.txt」，
     * 理由再报一次工具名，用户看到的是两个名字讲同一件事，还得自己去查 delete_path 是什么。
     * 只换措辞——判定、ruleId、grantScope 一个字不动。
     */
    const target = pathArgs(args)[0];
    candidate ??= ask(
      target === undefined ? "要删除东西，无法撤销" : `要删除 ${target}，无法撤销`,
      "tool.always_ask",
      null,
    );
  }

  if (candidate !== null) {
    // ④ 历史授权：只有本次调用的指纹精确命中才放行。
    //    早期实现是"只要有任意一条授权就放行"——那等于用户批准过一次读文件，
    //    之后所有工具调用都免审批。指纹比对是这条规则的全部意义所在。
    //    grantScope 为 null 的规则（递归删除/密钥/系统目录）永远不查授权，双保险。
    const rememberable = candidate.grantScope !== null;
    if (rememberable && input.fingerprint !== undefined && grants.includes(input.fingerprint)) {
      return allow("命中已记住的授权", "grant.hit");
    }
    return candidate;
  }

  return allow("按当前档位放行", "default");
}

function tierLabel(t: PermissionTier): string {
  return t === "readonly" ? "只读" : t === "workspace" ? "工作区" : "完全";
}
