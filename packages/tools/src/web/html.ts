/**
 * 极简 HTML 处理：只做"把网页变成能读的文字"和"从搜索结果页里抠出标题链接"。
 *
 * 为什么不引 cheerio / jsdom：一个要整棵 DOM 树，一个要跑完整解析器，为的是
 * 一个"去标签 + 断行"的活。正则在这两种输入上够用，而且**没有解析失败会抛错**这回事——
 * 抓到半截 HTML 时正则只是少匹配几条，不会让整次抓取失败。
 */

/** 命名实体只解最常见的那些：剩下的原样留着，比解错成乱码好。 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

export function decodeEntities(text: string): string {
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** 去标签、解实体、折叠空白。用于搜索结果里的标题与摘要（一行文字）。 */
export function stripTags(html: string): string {
  return decodeEntities(String(html).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 网页正文提取：去脚本样式，块级标签断行，其余标签变空格。
 *
 * 不做"正文区域识别"（readability 那一套）：那要看 DOM 结构与密度启发式，
 * 代价是几百行代码和不可预期的失败模式。多留一点导航文字，比少给一段正文好——
 * 模型自己能看出哪段是导航。
 */
export function htmlToText(html: string): string {
  let text = String(html);
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<(script|style|noscript|template|svg|iframe|head)\b[\s\S]*?<\/\1>/gi, " ");
  // 导航/页头/页脚整块丢掉：维基这类站点的菜单能占正文前面好几千字，
  // 模型读它等于花钱读"跳转到内容 / 主菜单 / 隐藏"。这四个标签的含义足够明确，删了不会误伤正文。
  text = text.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, " ");
  // 自闭合的 head 之前的内容已经去掉；这里处理 <head> 未闭合的残页
  text = text.replace(/<head\b[\s\S]*?(?=<body\b|$)/gi, " ");
  // 块级元素与换行元素：先变成换行标记，避免它们被下面的"标签→空格"抹平
  text = text.replace(/<\/?(p|div|section|article|header|footer|table|thead|tbody|tr|ul|ol|dl|figure|blockquote|form|address|h[1-6])\b[^>]*>/gi, "\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<li\b[^>]*>/gi, "\n- ");
  text = text.replace(/<td\b[^>]*>/gi, " ");
  // 剩下的行内标签直接去掉（不换空格，否则"文<em>字</em>"会变成"文 字"）
  text = text.replace(/<[^>]*>/g, "");
  text = decodeEntities(text);
  // 每行内部折叠空白，行间最多保留一个空行
  text = text
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

/** 从 <title> 拿标题；没有就用 og:title。拿不到返回空串。 */
export function extractTitle(html: string): string {
  const title = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title?.[1]) {
    const cleaned = stripTags(title[1]);
    if (cleaned !== "") return cleaned;
  }
  const og = String(html).match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i);
  return og?.[1] ? stripTags(og[1]) : "";
}
