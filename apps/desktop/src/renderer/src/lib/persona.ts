/**
 * 人格三视图（说话式 / 表单式 / 原始 Markdown）共用的纯函数。
 *
 * 三种视图编辑的是同一份 Markdown，这里只做"文本 ⇄ 四个字段"的搬运：不碰 React、不碰 RPC、不读时间。
 * 约定为什么这么定：
 * - 四段用二级标题锚定。表单视图需要四个稳定的落脚点，而 Markdown 里只有标题既能当锚点又不破坏阅读。
 * - 老数据没有标题（agents.ts 里的模板就是一段话），标题之前的正文全归"你是谁"——
 *   文档 §2 的人格模板本来就是"你是小林，一位跨境电商文案……"开头，老人格进表单能直接落对栏。
 * - 认不出来的标题连同正文进 extra，formatPersona 原样贴在最后：人格是用户的资产，
 *   宁可多留一段"备注"，也不能因为换了个视图就把字吞掉。
 */

export type PersonaForm = {
  who: string;
  style: string;
  how: string;
  avoid: string;
};

export type PersonaSectionKey = keyof PersonaForm;

export interface PersonaSection {
  key: PersonaSectionKey;
  /** formatPersona 写出的标题文字（不含 "## "）。 */
  heading: string;
  /** 表单视图里这一栏的名字。比 heading 短，直接当输入框的 label。 */
  label: string;
  /** 输入框的占位提示：空框会让人以为"这栏必须填点特别的" */
  hint: string;
}

export interface PersonaParseResult {
  form: PersonaForm;
  /** 认不出栏目的内容（连它自己的标题行），formatPersona 会原样贴回末尾。 */
  extra: string;
}

/** 四段的顺序就是表单从上到下、也是 formatPersona 写出的顺序。 */
export const PERSONA_SECTIONS: readonly PersonaSection[] = [
  {
    key: "who",
    heading: "你是谁",
    label: "你是谁",
    hint: "它叫什么、是什么角色。例如：你是小林，一位跨境电商文案。",
  },
  {
    key: "style",
    heading: "你的风格",
    label: "风格",
    hint: "怎么说话。例如：先给结论再给理由，不说套话。",
  },
  {
    key: "how",
    heading: "你怎么工作",
    label: "怎么工作",
    hint: "做事的习惯。例如：改代码前先读现有实现，查不到就直说不知道。",
  },
  {
    key: "avoid",
    heading: "你不做什么",
    label: "不做什么",
    hint: "边界与禁忌。例如：不猜数据，不替我做决定。",
  },
];

/**
 * 认老标题的关键词。故意留宽：用户会写"## 说话方式""## 语气""## 禁止事项"，
 * 这些语义上是同一栏，认不出来就只能进 extra，表单视图就白看了。
 */
const KEYWORDS: Record<PersonaSectionKey, readonly string[]> = {
  who: ["你是谁", "你是", "身份", "称呼", "角色", "定位", "自我介绍", "名字"],
  style: ["风格", "语气", "口吻", "说话", "表达", "文风", "措辞"],
  how: ["工作", "习惯", "怎么", "如何", "做法", "流程", "方法", "步骤", "做事"],
  avoid: ["不做", "不要", "别做", "禁止", "边界", "不能", "不许", "禁忌", "底线", "避免"],
};

/**
 * 一个标题可能同时命中多栏，所以匹配顺序要定死：
 * 边界类放最前——"工作边界""不能做的事"都含"工作/怎么"，但语义是禁止项，归错栏比进 extra 更糟；
 * who 排第二同理（"你是谁，怎么说话"讲的是身份，不是语气）。
 */
const MATCH_ORDER: readonly PersonaSectionKey[] = ["avoid", "who", "style", "how"];

/** 只认 ATX 标题（# 开头）。setext 下划线标题在人格里几乎见不到，多一套解析只多一处出错。 */
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;

/** 围栏代码块的开头：``` 或 ~~~ 三个以上。 */
const FENCE_OPEN = /^(`{3,}|~{3,})/;

function classifyHeading(heading: string): PersonaSectionKey | null {
  const text = heading.trim();
  if (text === "") return null;
  for (const key of MATCH_ORDER) {
    if (KEYWORDS[key].some((word) => text.includes(word))) return key;
  }
  return null;
}

interface Chunk {
  /** null 表示没认出来的标题：整块进 extra。 */
  key: PersonaSectionKey | null;
  /**
   * extra 块的标题行原文。认出来的标题会被 formatPersona 重写成标准标题，不必留；
   * 认不出来的必须一字不动地留着，否则"换个视图"就把用户的标题改了。
   */
  headingLine: string;
  lines: string[];
}

function trimBlankLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? "").trim() === "") start += 1;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end -= 1;
  return lines.slice(start, end);
}

function isFenceClose(line: string, char: string, size: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < size) return false;
  for (const ch of trimmed) {
    if (ch !== char) return false;
  }
  return true;
}

/**
 * 按标题切块。trackFences=false 时不做代码块识别。
 *
 * 为什么要两遍：正常闭合的围栏代码块里可能有 "## 你的风格"（用户贴了一段 Markdown 示例），
 * 那不能当标题切，所以先按围栏识别切一遍；但整篇的围栏要是根本没闭合，还按它去吞标题，
 * 就会把后面的人格全塞进一个"代码块"里——那是实打实的丢栏，比把标题认成标题糟得多，
 * 所以整篇围栏不闭合时退回"见标题就切"。
 */
function splitChunks(
  markdown: string,
  trackFences: boolean,
): { chunks: Chunk[]; openFence: boolean } {
  const chunks: Chunk[] = [];
  // 第一个标题之前的正文先按 who 收着，之后如果又出现 who 栏，按出现顺序接在后面
  let current: Chunk = { key: "who", headingLine: "", lines: [] };
  chunks.push(current);
  let fence: { char: string; size: number } | null = null;

  for (const line of markdown.split(/\r?\n/)) {
    if (trackFences) {
      if (fence !== null) {
        if (isFenceClose(line, fence.char, fence.size)) fence = null;
        current.lines.push(line);
        continue;
      }
      const open = FENCE_OPEN.exec(line.trimStart());
      if (open !== null) {
        const marker = open[1] ?? "";
        fence = { char: marker.slice(0, 1), size: marker.length };
        current.lines.push(line);
        continue;
      }
    }

    const heading = HEADING.exec(line);
    if (heading === null) {
      current.lines.push(line);
      continue;
    }
    // CommonMark 允许标题末尾用 # 收尾（"## 风格 ##"），去掉它再认关键词
    const title = (heading[2] ?? "").replace(/\s+#+$/, "").trim();
    const key = classifyHeading(title);
    current = { key, headingLine: key === null ? line : "", lines: [] };
    chunks.push(current);
  }

  return { chunks, openFence: fence !== null };
}

/** 一块的正文：去掉首尾空行，正文行原样保留（行尾空格也不动，免得动到硬换行）。 */
function chunkText(chunk: Chunk): string {
  const body = trimBlankLines(chunk.lines).join("\n");
  const head = chunk.headingLine.trim();
  if (head === "") return body;
  return body === "" ? chunk.headingLine : `${chunk.headingLine}\n${body}`;
}

/**
 * 把人格 Markdown 拆成四栏 + extra。
 *
 * 任意自由写法都要能落进去：没标题的整段进 who，认不出的标题连正文进 extra，
 * 同一个栏目出现两次就按出现顺序合并。落不进四栏的内容一个字都不丢。
 */
export function parsePersona(markdown: string): PersonaParseResult {
  const tracked = splitChunks(markdown, true);
  const { chunks } = tracked.openFence ? splitChunks(markdown, false) : tracked;

  const parts: Record<PersonaSectionKey, string[]> = { who: [], style: [], how: [], avoid: [] };
  const extra: string[] = [];

  for (const chunk of chunks) {
    const text = chunkText(chunk);
    if (text.trim() === "") continue;
    if (chunk.key === null) extra.push(text);
    else parts[chunk.key].push(text);
  }

  const form: PersonaForm = { who: "", style: "", how: "", avoid: "" };
  for (const section of PERSONA_SECTIONS) {
    form[section.key] = parts[section.key].join("\n\n");
  }
  return { form, extra: extra.join("\n\n") };
}

/**
 * 四栏（+ extra）写回 Markdown。
 *
 * 空栏不写空标题：原始 Markdown 视图里多四个空标题，只会让用户以为哪里坏了。
 * extra 贴在最后并保持原样，所以 parsePersona → formatPersona 是幂等的，
 * 表单视图里什么都没改时，保存不会改动用户的原文结构。
 */
export function formatPersona(form: PersonaForm, extra = ""): string {
  const blocks: string[] = [];
  for (const section of PERSONA_SECTIONS) {
    const body = trimBlankLines(form[section.key].split(/\r?\n/)).join("\n");
    if (body === "") continue;
    blocks.push(`## ${section.heading}\n${body}`);
  }
  const tail = trimBlankLines(extra.split(/\r?\n/)).join("\n");
  if (tail !== "") blocks.push(tail);
  return blocks.join("\n\n");
}

/**
 * 比较用的归一化：行尾空白与空行不算改动。
 * 用户在原始 Markdown 视图里多敲一个空格、多留一行空行，不该显示成"人格改了"。
 * 行首缩进保留——列表和代码块靠它，去掉就把两行不同的内容看成一样了。
 */
function normalizedLines(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line !== "");
}

export interface PersonaDiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/**
 * 中间段的行级 diff：LCS 表存"从 i/j 往后还能对上多少行"，再从前往后走一遍出结果。
 * 先剥掉公共前后缀——改人格一般只动一两行，剥完之后表通常只有几行见方。
 *
 * ponytail: 表占 n×m×4 字节，几千行单字行的极端输入会吃掉几十 MB；人格上限 4000 字，够不着。
 * 真遇到长文档 diff 再换 Myers。
 */
function diffMiddle(left: readonly string[], right: readonly string[]): PersonaDiffLine[] {
  const n = left.length;
  const m = right.length;
  if (n === 0) return right.map((text) => ({ kind: "add", text }));
  if (m === 0) return left.map((text) => ({ kind: "del", text }));

  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        left[i] === right[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    }
  }

  const out: PersonaDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      out.push({ kind: "same", text: left[i] ?? "" });
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
      out.push({ kind: "del", text: left[i] ?? "" });
      i += 1;
    } else {
      out.push({ kind: "add", text: right[j] ?? "" });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ kind: "del", text: left[i] ?? "" });
    i += 1;
  }
  while (j < m) {
    out.push({ kind: "add", text: right[j] ?? "" });
    j += 1;
  }
  return out;
}

/**
 * 行级 diff，给"看看改了什么"用。空行和行尾空白先归一化再比，
 * 否则说话式改完人格，diff 里全是空行噪声，看不出真正改了什么。
 */
export function personaDiff(before: string, after: string): PersonaDiffLine[] {
  const a = normalizedLines(before);
  const b = normalizedLines(after);

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tailA = a.length;
  let tailB = b.length;
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA -= 1;
    tailB -= 1;
  }

  const out: PersonaDiffLine[] = [];
  for (let i = 0; i < head; i += 1) out.push({ kind: "same", text: a[i] ?? "" });
  out.push(...diffMiddle(a.slice(head, tailA), b.slice(head, tailB)));
  for (let i = tailA; i < a.length; i += 1) out.push({ kind: "same", text: a[i] ?? "" });
  return out;
}

/** 归一化后比较：只多敲了空格或空行不算脏，避免"没改也弹保存"。 */
export function isPersonaDirty(before: string, after: string): boolean {
  const a = normalizedLines(before);
  const b = normalizedLines(after);
  if (a.length !== b.length) return true;
  return a.some((line, index) => line !== b[index]);
}
