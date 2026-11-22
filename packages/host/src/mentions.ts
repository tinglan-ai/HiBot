/**
 * 点名解析：从用户的一句话里找出被 @ 的参与者。
 *
 * 纯函数，不碰 Hono 也不碰数据库——宿主拿它决定“这一轮谁先开口”，
 * 单独放一个文件才不用起服务就能把规则测干净。规则本身也故意朴素：
 * 只认名单上的名字，不解析 Markdown、不做模糊匹配、不猜。猜错的代价是
 * 点名给错了人抢答，还不如让主 Bot 照常回。
 *
 * 委派是同一套规则的第二个用法：一只 Bot 在回复第一行开头 @ 同事。
 * 两个函数必须对“@小周周”给出同一个答案，所以名字匹配只有下面一份实现。
 */

export interface MentionCandidate {
  id: string;
  name: string;
}

/** 半角 @ 和全角 ＠ 都算：中文输入法下敲出来的是后者，用户不该因为这个点不到人 */
const AT_MARKS = new Set(["@", "＠"]);

const BLANK = /\s/u;

/**
 * 单轮最多 2 次 Bot→Bot 委派。
 *
 * 初始的 N 条回复不算（它们是用户唤醒的）；每多一次委派就多一次模型调用，
 * 不封顶的话一只 Bot 可以靠“交给下一位”把用户的账单滚成一条链。
 */
export const MAX_DELEGATIONS_PER_TURN = 2;

/**
 * 群聊系统提示里教模型怎么把活交给同事。
 *
 * 只给群聊加：单聊没有同事可交，多这一句只会让模型在没人可叫时乱写 @。
 */
export const DELEGATION_HINT = "需要另一位同事接手时，把「@名字」写在回复第一行的开头，一次只交给一个人。";

/** 按“最长名字优先”排好的名字清单（去空、去重）。两个解析函数共用。 */
function sortedNames(candidates: ReadonlyArray<MentionCandidate>): string[] {
  return [...new Set(candidates.map((c) => c.name).filter((name) => name !== ""))].toSorted(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
}

/** 从 start 开始匹配名单里最长的那个名字；没有返回 undefined。 */
function matchNameAt(text: string, start: number, names: ReadonlyArray<string>): string | undefined {
  return names.find((candidate) => text.startsWith(candidate, start));
}

/** 从用户的一句话里找出被点名的参与者 id，按 candidates 的顺序返回（去重）。没点名返回 []。 */
export function parseMentions(text: string, candidates: MentionCandidate[]): string[] {
  if (text === "" || candidates.length === 0) return [];

  // 长的先试：「小周周」必须排在「小周」前面，否则短名字会先把位置占掉
  const names = sortedNames(candidates);

  const hit = new Set<string>();
  for (let i = 0; i < text.length; i += 1) {
    if (!AT_MARKS.has(text.charAt(i))) continue;

    const start = i + 1;
    // @ 在句尾、或后面紧跟空格和换行：用户只是打了个 @ 符号，没点谁
    if (start >= text.length || BLANK.test(text.charAt(start))) continue;

    /**
     * 只认名单里最长的那个前缀：名单里有「小周周」时，@小周周 不会退回去命中「小周」。
     *
     * 名字后面直接接字也算点名：中文里「@小周你好」没人会补一个空格，
     * 要求分隔符等于让这个功能在中文里基本用不了。名单里只有「小周」时，
     * 「@小周周」会叫到小周——这是有意的取舍，猜错的代价只是多一个人回话。
     */
    const name = matchNameAt(text, start, names);
    if (name === undefined) continue; // 点了个名单外的名字
    hit.add(name);
  }

  // 顺序跟 candidates 走而不是跟句子走：调用方靠它决定谁先回话，
  // 而“谁在句子里先被提到”是随机的，不该决定群聊的发言顺序。
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    // 同名不同 id 都要回（群里真有两只能叫同一个名字的），同一个 id 只回一次
    if (!hit.has(candidate.name) || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    result.push(candidate.id);
  }
  return result;
}

/** 委派说明最多留多少码点：够放下“帮我审一下这份稿子”这类交代，又不会把整段粘进系统提示 */
const MAX_DELEGATION_REASON = 160;

/**
 * 解析一条回复开头的委派：@名字 ...
 *
 * 只认**第一个非空行**、且该行去掉前导空白后以 @ 开头。正文中间的 @ 只是“提到
 * 名字”，不是交接——最坏情况下用户读到的是一句正常的话，账单却多了一轮模型调用。
 *
 * reason 是这一行 trim 后的原文（最多 160 个码点，按码点切，不切半个 emoji）：
 * 界面与系统提示都要能回答“他到底交代了什么”。
 */
export function parseDelegation(
  text: string,
  candidates: ReadonlyArray<MentionCandidate>,
): { id: string; name: string; reason: string } | null {
  if (text === "" || candidates.length === 0) return null;

  const firstLine = text.split(/\r?\n/u).find((line) => line.trim() !== "");
  if (firstLine === undefined) return null;

  const line = firstLine.trimStart();
  if (!AT_MARKS.has(line.charAt(0))) return null;

  const name = matchNameAt(line, 1, sortedNames(candidates));
  if (name === undefined) return null; // 名单外/空名字：不委派
  const candidate = candidates.find((c) => c.name === name);
  if (candidate === undefined) return null;

  return {
    id: candidate.id,
    name,
    // 按码点切：展开运算符把代理对当一个字符，slice 会切出半个 emoji
    reason: [...firstLine.trim()].slice(0, MAX_DELEGATION_REASON).join(""),
  };
}

/**
 * 一条回复该委派给谁：解析第一行的 @，再按“自己、已说过话、上限”筛掉。
 *
 * 纯函数，宿主与单测共用一份规则。candidates 是这一轮活着的参与者快照
 * （已归档/已退群的不在里面），所以“名单外不认”同时就是“不委派给不在群里的人”。
 * delegatedCount 由调用方读库（见 turnPlans.countDelegatedForAttempt）：
 * 一次 runReplies 一个 attempt，内存计数在重启后归零，挡不住上限。
 */
export function pickDelegation(input: {
  text: string;
  authorAgentId: string;
  candidates: ReadonlyArray<MentionCandidate>;
  /** 本轮已经说过话（或已经排上队要说）的人 */
  spoken: ReadonlySet<string>;
  /** 这一轮已经落库的委派回合计 */
  delegatedCount: number;
}): { id: string; name: string; reason: string } | null {
  if (input.delegatedCount >= MAX_DELEGATIONS_PER_TURN) return null;
  const target = parseDelegation(input.text, input.candidates);
  if (target === null) return null;
  // 自己把活交给自己等于再答一遍，白花一次模型调用
  if (target.id === input.authorAgentId) return null;
  // 已经说过话的人不再被拉回来：链式委派必须有尽头
  if (input.spoken.has(target.id)) return null;
  return target;
}
