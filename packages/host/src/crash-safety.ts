/**
 * 崩溃事后修补的判定。
 *
 * 为什么单独抽出来：判定一旦写在启动流程里，就只能靠"起一台 Electron 再真杀一次"来验证，
 * 而真杀一次的代价是十几秒和一次整机重启。把"哪张卡该修、修成什么样"变成纯函数之后，
 * 单测直接把数据喂进去；E2E 只管证明"库里真有这种残留、重启后真的被修好"。
 */

/** 库里剩下的一张"运行中"工具卡（还没人替它收尾）。 */
export interface StuckToolPart {
  id: string;
  messageId: string;
  sessionId: string;
  /** 片段原始 JSON（turn.ts 里 ToolPart 的形状） */
  content: string;
}

/** 修补动作：把这张卡的内容改成什么。 */
export interface ToolPartRepair {
  partId: string;
  content: string;
}

/**
 * 修补后写在卡片上的说明。
 *
 * 只说事实：应用在调用过程中被关闭，这次调用没有跑完。
 * 不写"已自动重试""稍后会自动完成"——宿主不会重放工具调用（重放一次
 * run_command 可能真的多删一遍东西），写了就是骗人。
 */
export const INTERRUPTED_SUMMARY = "应用在调用过程中被关闭，这次调用没有跑完。";

/**
 * 这张卡是不是还挂在那里"运行中"。
 *
 * 解析失败一律返回 false：半截 JSON 的卡本来就渲染不出来（parseToolCard 返回 null），
 * 重写它等于替用户猜他看不见的那张卡长什么样。
 */
export function isStuckToolPart(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return typeof parsed === "object" && parsed !== null && (parsed as { status?: unknown }).status === "running";
}

/**
 * 挑出该修的卡，并给出修好之后的完整内容。
 *
 * parkedMessageIds 是"还挂着断点的消息"：那条回合是真的停在那里等用户点审批，
 * 工具的"运行中"是事实，改了就等于骗用户"这次调用失败了"，而他其实只要点一下允许。
 *
 * 键名顺序与 turn.ts 写卡时一致（toolName → argsPreview → status → summary）：
 * 同一个形状，界面与测试才不用为"谁写的卡"分两套解析。
 */
export function planStuckToolRepairs(
  parts: readonly StuckToolPart[],
  parkedMessageIds: Iterable<string>,
): ToolPartRepair[] {
  const parked = new Set(parkedMessageIds);
  const repairs: ToolPartRepair[] = [];
  for (const part of parts) {
    if (parked.has(part.messageId)) continue;
    if (!isStuckToolPart(part.content)) continue;
    const card = JSON.parse(part.content) as { toolName?: unknown; argsPreview?: unknown };
    repairs.push({
      partId: part.id,
      content: JSON.stringify({
        toolName: typeof card.toolName === "string" ? card.toolName : "",
        argsPreview: typeof card.argsPreview === "string" ? card.argsPreview : "",
        status: "error",
        summary: INTERRUPTED_SUMMARY,
      }),
    });
  }
  return repairs;
}
