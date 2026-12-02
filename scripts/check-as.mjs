import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind, visitEachChild } from "typescript/unstable/ast";
import { isAsExpression } from "typescript/unstable/ast/is";
import { createScanner } from "typescript/unstable/ast/scanner";
import { API } from "typescript/unstable/sync";

// ponytail: 2026-12-02 基线见 check-as-baseline.json，每个旧断言单独匹配。
// 新增无理由断言的允许数为 0。已有断言修改后，补理由即可通过门禁。
const root = fileURLToPath(new URL("../", import.meta.url));
const baseline = new URL("./check-as-baseline.json", import.meta.url);
const inventory = process.argv.includes("--inventory");
const remaining = new Map(inventory ? [] : Object.entries(JSON.parse(readFileSync(baseline, "utf8")).assertions));
const files = [...new Set(execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.ts", "*.tsx"], { cwd: root, encoding: "utf8" }).split("\0"))]
  .filter((file) => file && !/(^|\/)(node_modules|dist|out|\.recon)\//u.test(file))
  .toSorted();

const api = new API();
const findings = [];
try {
  const sources = files.flatMap((file) => {
    const absolute = resolve(root, file);
    try {
      return [{ file, absolute, source: readFileSync(absolute, "utf8") }];
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  });
  const snapshot = api.updateSnapshot({ openFiles: sources.map(({ absolute }) => absolute) });
  for (const { file, absolute, source } of sources) {
    const ast = snapshot.getDefaultProjectForFile(absolute)?.program.getSourceFile(absolute);
    if (!ast) throw new Error(`无法解析 ${file}`);
    const lines = source.split(/\r?\n/u);
    const scanner = createScanner(true);
    function visit(node) {
      if (isAsExpression(node)) {
        scanner.setText(source, node.expression.end, node.end - node.expression.end);
        if (scanner.scan() !== SyntaxKind.AsKeyword) throw new Error(`找不到 ${file} 中断言的 as 位置`);
        const asOffset = scanner.getTokenStart();
        const line = source.slice(0, asOffset).split("\n").length;
        const content = lines[line - 1].trim();
        const id = createHash("sha256").update(`${file}\0${source.slice(node.pos, node.end).replace(/\r\n/gu, "\n").trim()}\0${content}`).digest("hex");
        const explained = lines.slice(Math.max(0, line - 4), line - 1).some((text) => /^\s*\/\/\s*as:\s*\S/u.test(text));
        const allowance = remaining.get(id) ?? 0;
        const grandfathered = !explained && allowance > 0;
        if (grandfathered) remaining.set(id, allowance - 1);
        findings.push({ file, line, content, id, status: explained ? "explained" : grandfathered ? "baseline" : "missing" });
      }
      visitEachChild(node, visit);
      return node;
    }
    visit(ast);
  }
  snapshot.dispose();
} finally {
  api.close();
}

const count = (status) => findings.filter((entry) => entry.status === status).length;
const result = { total: findings.length, baseline: count("baseline"), explained: count("explained"), missing: count("missing") };
if (inventory || process.argv.includes("--json")) {
  console.log(JSON.stringify({ ...result, findings }, null, 2));
} else {
  if (!process.argv.includes("--count")) {
    for (const { file, line, content, status } of findings) console.log(`${file}:${line}: [${status}] ${content}`);
  }
  console.log(`check-as: total=${result.total} baseline=${result.baseline} explained=${result.explained} missing=${result.missing}`);
}
if (!inventory && result.missing > 0) process.exitCode = 1;
