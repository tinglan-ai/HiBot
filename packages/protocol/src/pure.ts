/**
 * 渲染器也能安全 import 的纯值 / 纯函数（子路径 `@hibot/protocol/pure`）。
 *
 * 为什么单开一个入口：protocol 的 dist 是打包产物，主入口里混着 zod schema，而
 * `z.object(...)` 是 impure call——rollup 保不住顶层 schema，于是渲染器只要 import
 * 主入口里的**任何一个值**，整条 zod 运行时（约 50KB gzip）就跟着进首屏。
 * 这个文件因此**不许 import zod**，也不许 import 主入口里的任何模块：加回来，
 * 省下的体积就还回去了（e2e/bundle-budget.spec.ts 会红）。
 *
 * 定义都写在这儿，原来那几个文件改成从这里 re-export，宿主侧与工具侧的 import
 * 路径、语义一字不变。
 */

/**
 * 5 段 cron 的解析与"下次触发时刻"（定时规则，PRD E7）。
 *
 * 放在 /pure 是因为渲染器要用它做"下次运行：明天 09:00"的实时预览——与宿主真正
 * 调度用的是同一份算法，两边不会推出两个不同的时刻。
 */
export * from "./cron-pure.js";

/**
 * 工具 → 中文动作词。
 *
 * 宿主（审批卡标题）与渲染器（工具卡标题）必须是同一份词表：分头写两份的结果已经见过——
 * 审批卡上写着 `delete_path：keep.txt`，旁边聊天流里的工具卡写着「删除 · keep.txt」，
 * 同一件事在两个地方叫两个名字，用户得先学会两套黑话。
 */
export const TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  read_file: "读文件",
  list_dir: "看目录",
  read_process_output: "读输出",
  write_file: "写文件",
  edit_file: "改文件",
  delete_path: "删除",
  run_command: "运行命令",
  kill_process: "结束进程",
  search_files: "搜索文件",
  request_tools: "申请工具",
  list_windows: "看窗口",
  read_ui_tree: "读界面",
  invoke_ui_element: "点控件",
  set_ui_value: "填输入框",
  send_hotkey: "发快捷键",
  window_control: "管窗口",
  // 要花钱的一次调用：标题上写清"这是画图"，用户点头前才知道自己在为一张图付钱
  generate_image: "生成图片",
};

/** 没登记的工具（插件、自定义）给通用动词，不猜它在干什么。 */
const DEFAULT_ACTION_LABEL = "调用工具";

export function toolActionLabel(toolName: string): string {
  return TOOL_ACTION_LABELS[toolName] ?? DEFAULT_ACTION_LABEL;
}

/**
 * 工具 → 类别名词（"删除"、"命令"）。审批中心的合并卡标题用它：「3 个同类操作 · 删除」。
 *
 * 和上面那份动词表是**两个词性、一份词源**：审批卡要说"它要做什么"（「删除 · build」），
 * 合并卡要说"这是哪一类事"（「3 个同类操作 · 删除」）。词性不同不能共用一条字符串，
 * 但账本只能有一本——分头写两份的结果已经见过：delete_path 一处叫「删除」、
 * 另一处叫「删掉」，用户以为在说两件事。
 *
 * 与 TOOL_ACTION_LABELS 的措辞差异是刻意保留的，别顺手"统一"：
 * search_files 的动作是「搜索文件」，塞进合并卡标题会变成「3 个同类操作 · 搜索文件」，
 * 比「· 找文件」长一截，窄面板里标题会被挤断。
 */
const TOOL_NOUNS: Readonly<Record<string, string>> = {
  delete_path: "删除",
  run_command: "命令",
  write_file: "写文件",
  edit_file: "改文件",
  read_file: "读文件",
  list_dir: "看目录",
  search_files: "找文件",
  // 这两个真的会进审批合并卡（每一条都要批准），所以必须有类别词：
  // 「3 个同类操作 · 点控件」比「3 个同类操作 · 操作」有用得多
  invoke_ui_element: "点控件",
  set_ui_value: "填输入框",
  send_hotkey: "发快捷键",
  window_control: "管窗口",
  generate_image: "画图",
};

/**
 * 没登记名词的工具给通用类别。
 *
 * 导出它是因为调用方要区分"查到了"和"没查到"：合并卡对没查到的工具还会再试一次
 * 描述前缀，把兜底词写死在两处就是又一次可漂移的复制。
 */
export const UNKNOWN_TOOL_NOUN = "操作";

export function toolNoun(toolName: string): string {
  return TOOL_NOUNS[toolName] ?? UNKNOWN_TOOL_NOUN;
}

/** 标题上限：再长就会换行盖住"允许"按钮，用户反而看不见那个要点的东西。 */
const MAX_DESCRIPTION_CHARS = 400;

/**
 * 每个工具的"目标"字段，按优先级排。
 *
 * 表驱动而不是串三元：每加一个工具都要在这里想一次"卡片标题上该写什么"，
 * 写在表里一眼看得出哪个工具还没被想过（没登记的退回 path/cwd/window）。
 *
 * - 操作界面的取 name：「点控件 · 七」比「点控件 · 计算器」有用得多；
 * - send_hotkey 取按键组合：「发快捷键 · Ctrl+S」正是用户要核对的那句话；
 * - run_command 取命令原文（工作目录由审批卡单独一行显示）。
 */
const TARGET_KEYS: Readonly<Record<string, readonly string[]>> = {
  run_command: ["command"],
  invoke_ui_element: ["name", "window"],
  set_ui_value: ["name", "window"],
  send_hotkey: ["keys", "window"],
  window_control: ["window"],
  // prompt 就是"要画什么"：「生成图片 · 一只雪地里的橘猫」比「生成图片」能核对得多
  generate_image: ["prompt"],
};

/** 其余工具（读文件、删路径、列目录…）取路径，再退到窗口标题 */
const DEFAULT_TARGET_KEYS: readonly string[] = ["path", "cwd", "window"];

/**
 * 从参数里挑出"它要动什么"。取不到就只给动作——不编造一个看不出真假的目标。
 */
function toolTarget(toolName: string, args: Record<string, unknown>): string | null {
  for (const key of TARGET_KEYS[toolName] ?? DEFAULT_TARGET_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

/**
 * 「动作 · 目标」的一句话描述。审批卡标题与工具卡标题都该用它。
 *
 * 递归删除单独给一个动词：删一个文件和删掉一整棵目录的后果差一个数量级，
 * 用户点开卡片正是来核对这个区别的，标题写成一模一样等于把差异藏了。
 */
export function describeToolCall(toolName: string, args: unknown): string {
  // as: 参数来自模型，形状不可信；不是对象就当作没有参数，别让一张审批卡因为坏 JSON 变成空白
  const record =
    typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const action =
    toolName === "delete_path" && record["recursive"] === true ? "递归删除" : toolActionLabel(toolName);
  const target = toolTarget(toolName, record);
  const text = target === null ? action : `${action} · ${target}`;
  return text.length > MAX_DESCRIPTION_CHARS ? text.slice(0, MAX_DESCRIPTION_CHARS) : text;
}

/**
 * 额度用完时那条错误里的固定短语（M3「预算」）。
 *
 * 界面靠它认出"这一条是关于钱的"，在错误条上多挂一个「去调高」按钮。
 * 为什么是一个短语而不是错误码：渲染器拿到的只是一段文字——宿主统一把异常包成
 * 「回复失败：…」，HTTP 的 code 到不了 ErrorBar 那一层；短语则原样穿过这层包装。
 * 放在协议里，宿主与界面各写一遍的漂移就没有了。
 */
export const BUDGET_BLOCKED_MARKER = "额度用完了";

/**
 * 「限额」输入框里一格文本的解析结果。
 *
 * 空 = 不限。0 与负数算**非法**而不是"不许花"：输入框里出现 0 几乎总是"还没想好"
 * 的残留，把它当成"一分钱都不许花"会让用户下一句话莫名其妙被拦住，而界面上那格
 * 看起来还是空的意思。
 */
export type BudgetLimitField = { ok: true; value: number | null } | { ok: false; reason: string };

/**
 * 预算上限的金额口径。
 *
 * 最多 4 位小数：给 $0.01 用"到分"的格式会变成 $0.01，但给 $0.005 就成了 $0.00——
 * 那是在说"免费"，而用户明明设了一道很小的闸。宿主写错误文案、界面写提示条都用这一份。
 */
export function formatBudgetUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0";
  return `$${Math.round(usd * 1e4) / 1e4}`;
}

export function parseBudgetLimitField(text: string): BudgetLimitField {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, reason: "要填大于 0 的数字；不限就留空" };
  }
  return { ok: true, value };
}

/** 一句必须出现在界面上的话：钱是估的，账单在供应商那边 */
export const USAGE_ESTIMATE_NOTE = "按网关返回的 usage 估算，实际账单以供应商为准。";

const tokenFormatter = new Intl.NumberFormat("zh-CN");

/**
 * token 数的展示口径。
 *
 * 与金额的格式化一起放在协议里：设置区和任务详情都要显示同一组数字，
 * 各写一份的话，某天只改了其中一边（一处 <$0.01、一处 $0.00）用户会以为哪里错了。
 */
export function formatUsageTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  return tokenFormatter.format(Math.round(tokens));
}

/**
 * 金额（美元）的展示口径。
 *
 * 量很小的时候不给 "$0.00"：那句话的意思是"免费"，而真相是"花了，只是不到一分钱"。
 * 有量就至少显示 <$0.01。没有量（或坏值）才是 $0。
 */
export function formatUsageCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/**
 * 同一条任务链最多续跑几次。
 *
 * 3 次是"值得再试一次"与"该停下来看原因"的交点：端口占用、锁文件、网络抖动，
 * 重试一两次就好；第三次还起不来，基本是命令或环境本身的问题，再点只是把同一个
 * 错误重放一遍。宿主与界面共用这一个数，别各写一个。
 */
export const MAX_TASK_RESUMES = 3;

/**
 * 记忆分类的中文名（《10-架构/03》§5）。
 *
 * 放 `/pure` 而不是 memory.ts：渲染器的记忆面板要显示它，而 memory.ts 带 zod——
 * 从主入口 import 一个值会把 50KB 的 zod 拉进首屏。
 */
export const MEMORY_CATEGORY_LABEL: Readonly<Record<string, string>> = {
  fact: "事实",
  preference: "偏好",
  project: "项目",
  lesson: "教训",
  other: "其它",
};

/** 到上限后的统一说法：宿主 409 的 detail 与界面上的提示必须是同一句，不能各说各话 */
export const TASK_RESUME_LIMIT_DETAIL = `这条命令已经重试 ${MAX_TASK_RESUMES} 次，先看看到底哪里卡住了。`;
