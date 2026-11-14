import type { SessionSummary } from "@hibot/protocol";

/**
 * 标题最多显示多少字。
 *
 * 面板一行放得下的量级：再长就截，"最后活跃"那一列才有位置。
 * 顶栏比这更窄，由 CSS 省略号再收一道；这里也截，是为了让 title 属性与读屏文案别拖一长串。
 */
const MAX_TITLE_CHARS = 30;

/**
 * 会话标题。
 *
 * 宿主要到用户发出第一条消息后才自动起标题，新建会话的 title 是 null。
 * 直接渲染空白行会让用户以为会话坏了，所以兜底成「新对话」。
 * 传 null 表示"还没拿到会话详情"（比如刚按 agent.sessionId 恢复），显示同一句，
 * 顶栏在打开面板之前也有个稳定的样子，不会先空一格再跳字。
 */
export function sessionTitle(session: Pick<SessionSummary, "title"> | null): string {
  const title = session?.title?.trim() ?? "";
  if (title === "") return "新对话";
  // 按码点切，不按 UTF-16 码元：按码元切会把 emoji 劈成半个代理对，列表里出 "�"
  const chars = Array.from(title);
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS).join("")}…` : title;
}
