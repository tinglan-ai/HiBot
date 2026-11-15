import { resolve } from "node:path";
import { isSystemDir, looksLikeSecret } from "@hibot/tools";

/**
 * 审批卡上的"影响面"。
 *
 * 为什么要有它：用户点允许之前得知道"这一下会动到什么、能不能撤销"。
 * 只给工具名和参数预览等于把判断责任推回给用户——他未必知道 delete_path 会递归删。
 *
 * 这里刻意是纯函数：不读文件系统、不碰数据库。审批可能来自历史记录（目标早已不存在），
 * 界面仍然要显示它当初要动哪个路径。
 */
export interface ApprovalInfo {
  /** 参数里的 path / cwd 解析成的绝对路径；参数里没有路径时为 null */
  targetPath: string | null;
  /** 一句话说清后果 */
  impact: string;
  /** 删除、命令、密钥文件、系统目录：界面上要标红 */
  highRisk: boolean;
}

const GENERIC_IMPACT = "将通过该工具操作你的电脑，请确认参数符合预期";

/**
 * 参数解析失败不能把审批卡变成空白：坏 JSON 恰恰是更该让用户看见的情况。
 * 这里只取需要的字段，不把完整参数带出去（宿主 DTO 白名单的另一半）。
 */
function parseArgs(argsRaw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(argsRaw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 坏 JSON：按"没有路径参数"处理，影响面仍按工具给出
  }
  return {};
}

function firstPathArg(args: Record<string, unknown>): string | null {
  for (const key of ["path", "cwd"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

export function describeApproval(
  toolName: string,
  argsRaw: string,
  baseDir: string = process.cwd(),
): ApprovalInfo {
  const args = parseArgs(argsRaw);
  const rawPath = firstPathArg(args);
  // 不存在也显示：审批发生在执行之前，路径此刻本来就可能还不存在（write_file 新建）
  const targetPath = rawPath === null ? null : resolve(baseDir, rawPath);

  let impact: string;
  switch (toolName) {
    case "delete_path":
      impact = "将删除该路径及其全部内容，无法撤销";
      break;
    case "write_file":
      impact = "将写入/覆盖文件，旧内容会备份到 .backup";
      break;
    case "edit_file":
      impact = "将修改文件内容，旧内容会备份";
      break;
    case "run_command":
      /**
       * 命令的"目标"是它的工作目录，不是某个 path 参数。
       *
       * 参数里没有 cwd 时用 baseDir（宿主的工作区）：那才是命令真正落地的地方，
       * 也是用户最想核对、最想复制去终端里自己跑一遍的那个路径。
       * 不给 targetPath 的话，命令类审批在界面上就没有可复制的路径——
       * 而它恰恰是最该被复核的一类。
       */
      impact = `将在 ${targetPath ?? baseDir} 执行命令，可能修改工作区文件或访问网络`;
      break;
    case "read_file":
      impact = "将读取文件内容并发送给模型";
      break;
    case "search_files":
    case "list_dir":
      impact = "将扫描工作区文件";
      break;
    default:
      impact = GENERIC_IMPACT;
  }

  // 删除和命令天然高风险；路径命中了密钥文件或系统目录同样要标红，
  // 哪怕工具本身只是 read_file——"把 .env 发给模型"不比删文件轻。
  const highRisk =
    toolName === "delete_path" ||
    toolName === "run_command" ||
    (targetPath !== null && (looksLikeSecret(targetPath) || isSystemDir(targetPath)));

  // 命令类一律给出工作目录：没有 cwd 参数时退回 baseDir，界面上才有可复制的路径
  const resolvedTarget = toolName === "run_command" ? (targetPath ?? resolve(baseDir)) : targetPath;
  return { targetPath: resolvedTarget, impact, highRisk };
}
