/**
 * Markdown 解析（纯函数，不碰 DOM、不产出 HTML 字符串）。
 *
 * 为什么手写而不引 marked/markdown-it/react-markdown：
 * 1. 解析结果是**结构化数据**，由组件映射成 React 元素树——一旦经过 HTML 字符串，
 *    就必须 dangerouslySetInnerHTML，而正文全部来自模型，等于把 XSS 直接交出去；
 * 2. 渲染范围是固定的十种语法，引一个完整解析器要它 90% 的能力都用不上，
 *    却要承担它把美元符号、脚注、HTML 直通解释成别的东西的风险。
 * 做不了的一律按纯文本输出：宁可少渲染，不要渲染错。
 *
 * 性能：流式时 text 每帧都变，parseBlocks 会被整段重跑，所以这里只用
 * 一次 split + 线性扫描，没有正则回溯、没有重复扫描（见 parseInlineAt 里的 dead 集合）。
 * 实测 20k 字（约 400 行、含代码块与表格）单次解析 ~3ms，一帧一解析完全不卡。
 */

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] };

export interface ListItem {
  children: Inline[];
  /** 只允许一层嵌套；更深层按纯文本塞进 children */
  nested: ListBlock | null;
}

export interface ListBlock {
  type: "list";
  ordered: boolean;
  /** 有序列表的起始序号（"3. " 开头就是 3） */
  start: number;
  items: ListItem[];
}

/** 表格的一行：每个格子是一段行内序列 */
export type TableRow = Inline[][];

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: 2 | 3 | 4; children: Inline[] }
  | {
      type: "code";
      lang: string | null;
      code: string;
      /** 流式中这段代码已经不会再变（围栏闭合了，或文本已定稿） */
      settled: boolean;
    }
  | ListBlock
  | { type: "quote"; children: Block[] }
  | { type: "hr" }
  | { type: "table"; head: TableRow; rows: TableRow[] };

export interface ParseOptions {
  /** 正在流式输出：未闭合的围栏仍然是代码块，只是标记为"还没定稿" */
  streaming?: boolean;
}

/** 行内嵌套上限：超过就把剩下的当纯文本，避免畸形输入把递归打穿 */
const MAX_INLINE_DEPTH = 3;

// 块级：开围栏 = 三个以上反引号 + 可选语言名；闭合围栏要求反引号不少于开围栏
const FENCE = /^ {0,3}(`{3,})[ \t]*([A-Za-z0-9+#._-]*)[^`]*$/;
const CLOSING_FENCE = /^ {0,3}(`{3,})[ \t]*$/;
// "## 标题"；收尾的 ### 必须前面有空格，否则 "C#" 这种会被吃掉
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>[ \t]?/;
// "- x" / "* x" / "1. x" / "2) x"
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;

export function parseBlocks(text: string, options: ParseOptions = {}): Block[] {
  // 流式中未闭合的围栏不是"写坏了"，是"还在长"；两种情况渲染完全一致——
  // 这正是产品要求的"闭合前后形态不变、不闪烁"：块类型不能随 streaming 切换，
  // 否则最后一帧和落库后那一帧就是两套 DOM，高度必然跳。
  // streaming 只决定 settled，组件据此在没定稿前先不摆「复制」。
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  return parseLines(normalized.split("\n"), 0, options.streaming === true);
}

function parseLines(lines: string[], quoteDepth: number, streaming: boolean): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const opener = fence[1] ?? "```";
      const lang = (fence[2] ?? "").trim();
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const closer = CLOSING_FENCE.exec(lines[j] ?? "");
        if (closer !== null && (closer[1] ?? "").length >= opener.length) {
          closed = true;
          break;
        }
        j += 1;
      }
      out.push({
        type: "code",
        lang: lang.length === 0 ? null : lang,
        code: lines.slice(i + 1, closed ? j : lines.length).join("\n"),
        settled: closed || !streaming,
      });
      i = closed ? j + 1 : lines.length;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      const depth = (heading[1] ?? "#").length;
      // 消息里不该出现页面级标题：h1/h2 一律降到 h2，h3/h4 到 h3，h5/h6 到 h4
      const level = depth <= 2 ? 2 : depth <= 4 ? 3 : 4;
      out.push({ type: "heading", level, children: parseInline(heading[2] ?? "") });
      i += 1;
      continue;
    }

    if (HR.test(line)) {
      out.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 引用只解析一层：再套一层 `>` 会变成正文里的字面字符（不做无限嵌套）
    if (quoteDepth === 0 && QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const match = QUOTE.exec(lines[i] ?? "");
        if (match === null) break;
        inner.push((lines[i] ?? "").slice(match[0].length));
        i += 1;
      }
      out.push({ type: "quote", children: parseLines(inner, quoteDepth + 1, streaming) });
      continue;
    }

    if (isTableStart(lines, i)) {
      const head = splitRow(line);
      const rows: TableRow[] = [];
      let j = i + 2;
      while (j < lines.length) {
        const row = lines[j] ?? "";
        if (row.trim().length === 0 || !row.includes("|")) break;
        rows.push(normalizeCells(splitRow(row), head.length).map((cell) => parseInline(cell)));
        j += 1;
      }
      out.push({ type: "table", head: head.map((cell) => parseInline(cell)), rows });
      i = j;
      continue;
    }

    if (matchItem(line) !== null) {
      const list = parseList(lines, i, true);
      out.push(list.block);
      i = list.next;
      continue;
    }

    // 段落：连续的行合成**一段**，行间换行留在同一个文本节点里，
    // 交给 .msg__text 的 white-space: pre-wrap 显示成换行。
    // 不能为了"每行一个元素"去拆——读屏和 E2E 的整句匹配都会碎。
    const paragraph: string[] = [];
    while (i < lines.length) {
      const row = lines[i] ?? "";
      if (row.trim().length === 0) break;
      if (paragraph.length > 0 && startsBlock(lines, i)) break;
      paragraph.push(row);
      i += 1;
    }
    out.push({ type: "paragraph", children: parseInline(paragraph.join("\n")) });
  }
  return out;
}

/** 这一行会不会开启一个新块（段落据此收尾） */
function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i] ?? "";
  if (line.trim().length === 0) return true;
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    HR.test(line) ||
    QUOTE.test(line) ||
    matchItem(line) !== null ||
    isTableStart(lines, i)
  );
}

interface RawItem {
  ordered: boolean;
  number: number;
  indent: number;
  text: string;
}

function matchItem(line: string): RawItem | null {
  const match = LIST_ITEM.exec(line);
  if (match === null) return null;
  const bullet = match[2] ?? "-";
  const ordered = /\d/.test(bullet);
  return {
    ordered,
    number: ordered ? Number.parseInt(bullet, 10) : 1,
    indent: (match[1] ?? "").length,
    text: match[3] ?? "",
  };
}

/**
 * 列表：同级项合成一个列表，缩进更深的项做成一层嵌套。
 *
 * 第二层以下一律按纯文本塞回当前项：模型偶尔混用 2/4 空格缩进，
 * 猜层级的结果常常是"看起来像列表但语义是错的"，不如只保证最稳的两层。
 */
function parseList(
  lines: string[],
  start: number,
  allowNested: boolean,
): { block: ListBlock; next: number } {
  const head = matchItem(lines[start] ?? "");
  const baseIndent = head?.indent ?? 0;
  const ordered = head?.ordered ?? false;
  const listStart = head?.number ?? 1;
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      // 空行不立刻结束：模型常写"松列表"（项之间空一行），那是同一个列表
      let j = i + 1;
      while (j < lines.length && (lines[j] ?? "").trim().length === 0) j += 1;
      const peek = j < lines.length ? matchItem(lines[j] ?? "") : null;
      if (peek === null || peek.indent !== baseIndent || peek.ordered !== ordered) break;
      i = j;
      continue;
    }
    const item = matchItem(line);
    if (item === null) break;
    if (item.indent === baseIndent) {
      // 有序与无序交替出现就是两个列表（渲染上也该分开）
      if (item.ordered !== ordered) break;
      items.push({ children: parseInline(item.text), nested: null });
      i += 1;
      continue;
    }
    if (item.indent < baseIndent) break;
    const last = items.at(-1);
    if (last === undefined) break;
    if (!allowNested || last.nested !== null) {
      appendText(last.children, line.trim());
      i += 1;
      continue;
    }
    const nested = parseList(lines, i, false);
    last.nested = nested.block;
    i = nested.next;
  }
  return { block: { type: "list", ordered, start: listStart, items }, next: i };
}

function appendText(children: Inline[], text: string): void {
  const tail = children.at(-1);
  if (tail !== undefined && tail.type === "text") {
    tail.text = tail.text + "\n" + text;
    return;
  }
  children.push({ type: "text", text });
}

function isTableStart(lines: string[], i: number): boolean {
  const head = lines[i] ?? "";
  const separator = lines[i + 1] ?? "";
  if (!head.includes("|")) return false;
  if (!separator.includes("|")) return false;
  const cells = splitRow(separator);
  if (!cells.every((cell) => /^:?-+:?$/.test(cell))) return false;
  // 列数对不上说明这根本不是一张表（多半是正文里随手写的竖线），按纯文本走
  return cells.length === splitRow(head).length;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const body = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const withoutTail = body.endsWith("|") ? body.slice(0, -1) : body;
  return withoutTail.split("|").map((cell) => cell.trim());
}

/** 数据行与表头列数不一致时补齐/截断，别让缺一列把整张表打歪 */
function normalizeCells(cells: string[], width: number): string[] {
  const out = cells.slice(0, width);
  while (out.length < width) out.push("");
  return out;
}

export function parseInline(text: string): Inline[] {
  return parseInlineAt(text, 0);
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n";
}

function parseInlineAt(text: string, depth: number): Inline[] {
  const out: Inline[] = [];
  /**
   * 已知"后面不会再出现这个定界符"的记号。
   *
   * 没有它的话，一长串孤立的星号（模型写着写着就断了）会让每个星号都把剩余文本
   * 从头扫一遍，20k 字就是 O(n²)——流式时每帧跑一次直接掉帧。
   */
  const dead = new Set<string>();
  let mark = 0;
  let i = 0;
  const flush = (end: number): void => {
    if (end > mark) out.push({ type: "text", text: text.slice(mark, end) });
  };

  while (i < text.length) {
    const ch = text[i] ?? "";

    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      // 行内代码先于强调处理，所以 `a*b*c` 里的星号不会被当成斜体
      if (end > i + 1) {
        flush(i);
        out.push({ type: "code", text: text.slice(i + 1, end) });
        i = end + 1;
        mark = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "[") {
      const link = depth < MAX_INLINE_DEPTH ? readLink(text, i) : null;
      if (link !== null) {
        flush(i);
        out.push({ type: "link", href: link.href, children: parseInlineAt(link.label, depth + 1) });
        i = link.end;
        mark = i;
        continue;
      }
      i += 1;
      continue;
    }

    if ((ch === "*" || ch === "~") && depth < MAX_INLINE_DEPTH) {
      const pair = ch === "~" ? "~~" : text[i + 1] === "*" ? "**" : "*";
      const innerStart = i + pair.length;
      const first = text[innerStart];
      // 记号后面紧跟空白就不可能是强调开头（"2 * 3 * 4" 不许出斜体）
      if (!dead.has(pair) && first !== undefined && !isSpace(first)) {
        const close = findCloser(text, innerStart, pair);
        if (close === -1) {
          dead.add(pair);
        } else {
          flush(i);
          const kind = pair === "~~" ? "del" : pair === "**" ? "strong" : "em";
          out.push({
            type: kind,
            children: parseInlineAt(text.slice(innerStart, close), depth + 1),
          });
          i = close + pair.length;
          mark = i;
          continue;
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flush(text.length);
  return out;
}

/** 找闭合符的位置；返回 -1 表示整段后面都没有能用的闭合符 */
function findCloser(text: string, innerStart: number, pair: string): number {
  let at = text.indexOf(pair, innerStart);
  while (at !== -1) {
    const before = text[at - 1];
    // 闭合符前面是空白 → 它其实是另一个记号的开头，不算结束
    if (at > innerStart && before !== undefined && !isSpace(before)) return at;
    at = text.indexOf(pair, at + pair.length);
  }
  return -1;
}

function readLink(text: string, start: number): { label: string; href: string; end: number } | null {
  const close = text.indexOf("]", start + 1);
  if (close === -1 || text[close + 1] !== "(") return null;
  const end = text.indexOf(")", close + 2);
  if (end === -1) return null;
  const label = text.slice(start + 1, close);
  const href = text.slice(close + 2, end).trim();
  if (label.trim().length === 0 || !isSafeHref(href)) return null;
  return { label, href, end: end + 1 };
}

/**
 * 只放行白名单协议。
 *
 * 消息正文是模型写的，一个可点击的 javascript: 链接就是一条 XSS 通路；
 * file:// 则会把人往本机文件系统引——两者都按纯文本处理，不给点。
 */
function isSafeHref(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
}
