export type HighlightToken = { kind: "plain" | "keyword" | "string" | "number" | "comment" | "punctuation"; value: string };

const KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "do", "else",
  "export", "extends", "false", "finally", "for", "from", "function", "if", "import", "in", "interface", "let",
  "new", "null", "of", "return", "static", "throw", "true", "try", "type", "undefined", "var", "while", "yield",
]);

const TOKEN = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b|[{}()[\].,:;])/g;

export function highlightCode(code: string, language: string | null): HighlightToken[] {
  if (language !== null && !/^(?:js|jsx|ts|tsx|json|css|html|sh|bash|yaml|yml|python|py|sql|md|markdown)$/i.test(language)) {
    return [{ kind: "plain", value: code }];
  }
  const tokens: HighlightToken[] = [];
  let offset = 0;
  for (const match of code.matchAll(TOKEN)) {
    const value = match[0];
    const start = match.index ?? offset;
    if (start > offset) tokens.push({ kind: "plain", value: code.slice(offset, start) });
    const kind = value.startsWith("//") || value.startsWith("/*") || value.startsWith("#")
      ? "comment"
      : value.startsWith("\"") || value.startsWith("'") || value.startsWith("`")
        ? "string"
        : /^\d/.test(value)
          ? "number"
          : /^[{}/()[\].,:;]/.test(value)
            ? "punctuation"
            : KEYWORDS.has(value)
              ? "keyword"
              : "plain";
    tokens.push({ kind, value });
    offset = start + value.length;
  }
  if (offset < code.length) tokens.push({ kind: "plain", value: code.slice(offset) });
  return tokens;
}
