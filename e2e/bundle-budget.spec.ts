import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";

/**
 * 首屏 JS 体积门禁。
 *
 * **依赖构建产物**：先跑 `cd apps/desktop && npx electron-vite build`。
 * 没构建过就 skip——不假装量过，也不拿旧产物冒充新数字。
 *
 * 为什么单独一条 spec：260KB 的预算以前只写在文档里，"谁让它涨的"从来没人算得清。
 * 这里把 index.html 真正会在首帧前请求的 js 全抓出来，逐个报 raw/gzip：
 * 以后涨了，一眼就能看出是哪个文件涨的，不用再手工量一遍。
 *
 * 为什么 <link rel="modulepreload"> 也要算：上一轮把 zod 拆成独立 chunk 挂在上面，
 * 结果首个 chunk 小了、首屏总量反而涨了 3.2KB。只盯入口那一个文件会漏掉这种情况。
 */

const RENDERER_OUT = resolve(process.cwd(), "apps/desktop/out/renderer");
const INDEX_HTML = resolve(RENDERER_OUT, "index.html");

/**
 * 首屏预算：全部 js 合计 **120KB gzip**。
 *
 * 这个数跟着两次真实的削减走：解耦 zod 之前 258.6KB → 之后 215.9KB →
 * **打开 minify 之后 105.9KB**（那次降幅最大，也最荒唐：渲染器构建从来没压过）。
 * 留 14KB 余量给"下一块界面"，但别再往上调——先看是不是又多带了什么进首屏。
 */
const BUDGET_KB = 120;
// 106.5 KiB 是 Stage A 当轮的自定目标；本轮唯一验收清单的内部目标为 115 KiB，硬预算 120 KiB 不变。
const STAGE_A_MAX_KB = 115;

/**
 * zod 特征串：渲染器的首屏里不该再出现它们。
 * 校验走手写的 lib/event-parse.ts（见那条契约测试），协议 schema 只归宿主持有。
 */
const ZOD_MARKERS = ["ZodError", "$ZodType", "invalid_type", "unrecognized_keys", "discriminatedUnion"] as const;

/** 从 index.html 抓首屏一定会下载的 js：<script src> 与 <link rel="modulepreload"> */
function firstScreenScripts(html: string): string[] {
  const found: string[] = [];
  for (const tag of html.match(/<script\b[^>]*>/g) ?? []) {
    const src = /\bsrc="([^"]+)"/.exec(tag)?.[1];
    if (src !== undefined) found.push(src);
  }
  for (const tag of html.match(/<link\b[^>]*>/g) ?? []) {
    if (!/\brel="modulepreload"/.test(tag)) continue;
    const href = /\bhref="([^"]+)"/.exec(tag)?.[1];
    if (href !== undefined) found.push(href);
  }
  return found.filter((path) => path.endsWith(".js"));
}

test.describe("首屏体积", () => {
  test("index.html 引到的 js 合计 ≤ 120KB gzip，且不含 zod 特征", () => {
    test.skip(!existsSync(INDEX_HTML), "没有构建产物：先在 apps/desktop 跑 npx electron-vite build");

    const html = readFileSync(INDEX_HTML, "utf8");
    const refs = firstScreenScripts(html);
    expect(refs.length, "index.html 里一个首屏 js 都没抓到：解析规则可能过期了").toBeGreaterThan(0);

    const rows = refs.map((ref) => {
      // index.html 里的路径是相对的（./assets/xxx.js），基准是它自己所在的目录
      const body = readFileSync(resolve(dirname(INDEX_HTML), ref));
      return { ref, raw: body.length, gzip: gzipSync(body, { level: 9 }).length, text: body.toString("utf8") };
    });

    for (const row of rows) {
      console.log(row.ref + "  raw " + (row.raw / 1024).toFixed(1) + "KB  gzip " + (row.gzip / 1024).toFixed(1) + "KB");
    }
    const rawKb = rows.reduce((sum, row) => sum + row.raw, 0) / 1024;
    const gzipKb = rows.reduce((sum, row) => sum + row.gzip, 0) / 1024;
    console.log("首屏合计 raw " + rawKb.toFixed(1) + "KB  gzip " + gzipKb.toFixed(1) + "KB（预算 " + BUDGET_KB + "KB）");

    expect(gzipKb, "首屏 js 合计 " + gzipKb.toFixed(1) + "KB gzip，超出预算 " + BUDGET_KB + "KB").toBeLessThanOrEqual(
      BUDGET_KB,
    );
    expect(gzipKb, `Stage A 首屏 gzip 实测 ${gzipKb} KiB`).toBeLessThanOrEqual(STAGE_A_MAX_KB);

    for (const row of rows) {
      for (const marker of ZOD_MARKERS) {
        expect(row.text.includes(marker), row.ref + " 里还有 zod 特征「" + marker + "」").toBe(false);
      }
    }
  });
});
