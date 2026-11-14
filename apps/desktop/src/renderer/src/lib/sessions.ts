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

/**
 * Windows 文件名里不允许出现的字符。
 *
 * 标题是用户随手打的：会写「周报/11月」「Re: 明天」，这些字符直接拼进保存框会被拒，
 * 或者被系统当成路径分隔符。控制字符一并去掉——粘贴进来的标题里可能夹着看不见的换行。
 */
const WINDOWS_ILLEGAL_CHARS = /[\\/:*?"<>|]/g;

/** 控制字符单独判：写进正则字面量会被 lint 拦（规则不区分"故意的"和"手滑的"）。*/
function stripControlChars(raw: string): string {
  return Array.from(raw)
    .filter((ch) => ch.charCodeAt(0) >= 0x20)
    .join("");
}

/**
 * 导出对话时的建议文件名。
 *
 * 标题可能是 null（还没起名）或全是非法字符，兜底成「对话」：保存框弹出来时文件名一栏
 * 空着，等于让用户自己收尾。结尾的点和空格也要去掉——Windows 会静默吞掉它们，
 * 保存下来的文件名和显示的名字就对不上了。
 *
 * ponytail: 不处理 CON/NUL 这类保留设备名，保存框会拒绝并让用户改个名，代价只是一次重试。
 */
export function exportFileName(title: string | null): string {
  const base = stripControlChars(title ?? "")
    .replace(WINDOWS_ILLEGAL_CHARS, "")
    .replace(/[. ]+$/, "")
    .trim();
  const name = base === "" ? "对话" : base;
  // 标题自己已经带 .md 就不叠第二层：用户起的名字应该被尊重，`周报.md.md` 看着像 bug
  return /\.md$/i.test(name) ? name : `${name}.md`;
}
