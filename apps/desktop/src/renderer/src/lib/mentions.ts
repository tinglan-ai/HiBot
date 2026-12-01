/**
 * 输入框里的 @ 联想。
 *
 * 宿主的 mentions.ts 负责"这句话点了谁"；这里只负责"用户正在打谁"——
 * 一个纯文本函数，不碰 DOM，才好单测。两边的名字口径必须一致（都按名字前缀），
 * 否则会出现"联想补上了、发出去却没人回"。
 */

/** 联想候选：只用到这三样，别把整个 AgentSummary 传进来 */
export interface MentionTarget {
  id: string;
  name: string;
  emoji: string;
  /** 角色/分工标签（群聊候选第三列展示，可选） */
  role?: string | null;
  /** 头像引用；不传时按 emoji 渲染（单测与旧调用方不必补） */
  avatar?: string | null;
}

/** 光标前那一段 "@xxx" 的位置（start 指向 @ 本身，end 是光标） */
export interface MentionRange {
  query: string;
  start: number;
  end: number;
}

/**
 * 光标前是否正打着一个 @。
 *
 * 遇到空白就停：`@小 周` 这种名字带空格的情况联想不出来（用户得手打），
 * 但换来的是"打完名字敲空格，候选立刻消失"这个可预期的行为——
 * 反过来让空白继续累积，一句话里有两个 @ 时就会一直挂着一个错的列表。
 */
export function mentionQueryAt(text: string, caret: number): MentionRange | null {
  const end = Math.max(0, Math.min(caret, text.length));
  for (let i = end - 1; i >= 0; i -= 1) {
    const ch = text[i];
    // 中文输入法下打出的是全角 ＠，宿主两种都认，这里也得认
    if (ch === "@" || ch === "＠") return { query: text.slice(i + 1, end), start: i, end };
    if (ch === "\n" || ch === " " || ch === "\t" || ch === "\u3000") return null;
  }
  return null;
}

/**
 * 按前缀筛候选人。
 *
 * 空 query（刚打出 @）返回全部——群里就三五个人，列出来比让用户回忆名字好。
 *
 * 不排序：群成员顺序是用户自己定的（主 Bot 第一），按拼音重排会让
 * 候选列表和「群成员」那一栏的顺序对不上，用户反而要重新找一遍。
 */
export function matchMentionTargets(
  targets: readonly MentionTarget[],
  query: string,
): MentionTarget[] {
  const q = query.trim().toLowerCase();
  return q === "" ? [...targets] : targets.filter((t) => t.name.toLowerCase().startsWith(q));
}

/**
 * 把选中的名字补进文本，并把光标放到名字后面。
 *
 * 尾部补一个空格：不补的话接着打的字会粘在名字上（`@小周你好`），
 * 宿主虽然也认，但用户看到的是一串糊在一起的字，改起来很别扭。
 */
export function applyMention(
  text: string,
  range: MentionRange,
  name: string,
): { text: string; caret: number } {
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  const inserted = "@" + name + " ";
  return { text: before + inserted + after, caret: before.length + inserted.length };
}
