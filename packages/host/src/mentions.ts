/**
 * 点名解析：从用户的一句话里找出被 @ 的参与者。
 *
 * 纯函数，不碰 Hono 也不碰数据库——宿主拿它决定"这一轮谁先开口"，
 * 单独放一个文件才不用起服务就能把规则测干净。规则本身也故意朴素：
 * 只认名单上的名字，不解析 Markdown、不做模糊匹配、不猜。猜错的代价是
 * 点名给错了人抢答，还不如让主 Bot 照常回。
 */

export interface MentionCandidate {
  id: string;
  name: string;
}

/** 半角 @ 和全角 ＠ 都算：中文输入法下敲出来的是后者，用户不该因为这个点不到人 */
const AT_MARKS = new Set(["@", "＠"]);

const BLANK = /\s/u;

/** 从用户的一句话里找出被点名的参与者 id，按 candidates 的顺序返回（去重）。没点名返回 []。 */
export function parseMentions(text: string, candidates: MentionCandidate[]): string[] {
  if (text === "" || candidates.length === 0) return [];

  // 长的先试：「小周周」必须排在「小周」前面，否则短名字会先把位置占掉
  const names = [...new Set(candidates.map((c) => c.name).filter((name) => name !== ""))].toSorted(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );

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
    const name = names.find((candidate) => text.startsWith(candidate, start));
    if (name === undefined) continue; // 点了个名单外的名字
    hit.add(name);
  }

  // 顺序跟 candidates 走而不是跟句子走：调用方靠它决定谁先回话，
  // 而"谁在句子里先被提到"是随机的，不该决定群聊的发言顺序。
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
