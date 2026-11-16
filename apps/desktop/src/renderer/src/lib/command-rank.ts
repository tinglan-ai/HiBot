/**
 * 命令面板的结果排序。
 *
 * 面板的整个手感都压在这一层：按下 Ctrl+K 打两个字就回车，得跑对那一条。
 * 所以排序口径只有一句"越像就是它，越靠前"，而且**同分不动**——
 * 同分还重排的话，多打一个字列表就在眼前跳，回车会落到一条刚挪过来的动作上。
 *
 * 纯函数、不碰 DOM：E2E 只能验"按了键有没有反应"，"「设置」该排在「打开设置」前面"
 * 这种口径只有单测说得清。
 */

/** 参与排序的一条：标题是主字段，keywords 是别名（打"审批"能命中「需要你」） */
export interface RankableItem {
  readonly title: string;
  readonly keywords?: readonly string[];
}

/** 命中层级，只用来比较大小，不直接当分数 */
const LEVEL_NONE = 0;
const LEVEL_FUZZY = 1;
const LEVEL_CONTAINS = 2;
const LEVEL_PREFIX = 3;
const LEVEL_EXACT = 4;

/**
 * 标题命中与关键词命中的权重差。
 *
 * 比层级最大值（4）还大：凡是"标题里出现了"的，都排在"只在关键词里出现"的前面。
 * 关键词的作用是"能被搜到"，不是"更相关"——用户在面板里打的字默认是在说标题。
 */
const TITLE_WEIGHT = 10;

/** 大小写不敏感靠它；顺手去掉首尾空白，" 设置 " 和 "设置" 是同一次查询 */
function normalize(text: string): string {
  return text.trim().toLowerCase();
}

/** 子序列：查询的每个字都按顺序出现在文本里。容忍漏字（"打设"命中"打开设置"） */
function isSubsequence(query: string, text: string): boolean {
  let at = 0;
  for (const char of query) {
    const found = text.indexOf(char, at);
    if (found < 0) return false;
    at = found + 1;
  }
  return true;
}

/** 一个字段的命中层级。中文不做分词：整串参与比较，"审"和"批"各自出现不算命中"审批" */
function levelOf(query: string, text: string): number {
  if (query === "" || text === "") return LEVEL_NONE;
  if (text === query) return LEVEL_EXACT;
  if (text.startsWith(query)) return LEVEL_PREFIX;
  if (text.includes(query)) return LEVEL_CONTAINS;
  return isSubsequence(query, text) ? LEVEL_FUZZY : LEVEL_NONE;
}

/** 一条的得分；0 表示不命中。空查询给 1：全部保留，交给调用方的原顺序 */
export function scoreItem(item: RankableItem, query: string): number {
  const needle = normalize(query);
  if (needle === "") return 1;
  const title = levelOf(needle, normalize(item.title));
  let keyword = LEVEL_NONE;
  for (const alias of item.keywords ?? []) {
    keyword = Math.max(keyword, levelOf(needle, normalize(alias)));
  }
  return Math.max(title * TITLE_WEIGHT, keyword);
}

/** 过滤 + 排序。同分按入参顺序（稳定）；空查询原样返回全部 */
export function rankItems<T extends RankableItem>(items: readonly T[], query: string): T[] {
  const needle = normalize(query);
  if (needle === "") return [...items];
  const scored: { item: T; index: number; score: number }[] = [];
  items.forEach((item, index) => {
    const score = scoreItem(item, needle);
    if (score > 0) scored.push({ item, index, score });
  });
  // 下标兜底而不是依赖引擎的稳定排序：同分时"原来第几条"永远是第二关键字
  scored.sort((a, b) => (a.score === b.score ? a.index - b.index : b.score - a.score));
  return scored.map((entry) => entry.item);
}
