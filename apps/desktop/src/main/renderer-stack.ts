import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * 把渲染进程堆栈里的**压缩位置**还原成源码位置（开发/调试用）。
 *
 * 背景：渲染器上一轮打开了 minify（首屏 215.9 → 105.7KB gzip），从此
 * 渲染进程一报错，主进程看到的只是 `index-BXoe_azx.js:1:284517` 这种位置，
 * 而这个文件只有一行——等于没有堆栈。
 *
 * 为什么符号化放在主进程而不是渲染器：渲染器在打包产物里跑，能用的只有压缩后的
 * 那个模块；主进程能用 Node 的 fs 读同目录的 `.map`，用 Node 自带的
 * `module.SourceMap`（v13.7 就有，Electron 45 里能在）做查询——**不装依赖，也不手写
 * Source Map 解析器**。手写 VLQ 解码器是这类需求最常见的过度实现，标准库已经有了。
 *
 * 边界（写清楚免得下次有人以为它管所有情况）：
 * - 只认 `file://…*.js:行:列` 这种帧。blob:/eval/匿名帧原样留着——那本来就没有 map；
 * - `hidden` sourcemap 的产物里没有 `//# sourceMappingURL` 注释，所以这里靠
 *   "同目录下的同名 .map" 找，而不是读注释：也就不会出现"注释指错文件"的问题；
 * - 只做**堆栈文本的改写**，不改错误对象、不影响渲染器。生产包里没有 .map 时
 *   整条路径退化成"原样返回"。
 */

/** 堆栈里带位置的一段：`file:///D:/…/assets/index-abc.js:1:284517` */
const FRAME_PATTERN = /(file:\/\/[^\s()"']+?\.js):(\d+):(\d+)/gu;

/**
 * CDP `Runtime.exceptionThrown` 里我们用得到的那点形状。
 *
 * 自己声明而不 import electron：这个模块要能在 node 环境的单测里直接跑，
 * 而且真正需要的只有"帧的 url + 行列"三个字段。
 */
export interface ExceptionDetailsLike {
  text?: string;
  exception?: { description?: string };
  stackTrace?: {
    callFrames?: Array<{ url?: string; lineNumber?: number; columnNumber?: number; functionName?: string }>;
  };
}

/**
 * 把 CDP 的异常负载拼成一段可读的堆栈文本（调用方会再拿它去 symbolizeStack）。
 *
 * 为什么不用 Electron 的 `console-message`：实测它只给第一行（`Uncaught Error: xxx`），
 * sourceId 是空串，**根本没有堆栈**——拿它做符号化是没有输入的空转。
 * CDP 的 callFrames 才有 url/行列，这也是"用现成能力"里唯一拿得到结构化位置的路径。
 */
export function formatException(details: ExceptionDetailsLike): string {
  const description = details.exception?.description;
  // V8 的 description 本身就是 "Error: msg\n    at fn (url:line:col)" 的完整堆栈，别再拼一遍
  if (description !== undefined && description.includes("\n")) return description;
  const frames = (details.stackTrace?.callFrames ?? []).map((frame) => {
    const name = frame.functionName === undefined || frame.functionName === "" ? "<anonymous>" : frame.functionName;
    // CDP 的行列是 0 基，堆栈惯例是 1 基
    return "    at " + name + " (" + (frame.url ?? "") + ":" + String((frame.lineNumber ?? 0) + 1) + ":" + String((frame.columnNumber ?? 0) + 1) + ")";
  });
  const head = description ?? details.text ?? "渲染器未捕获异常";
  return frames.length === 0 ? head : head + "\n" + frames.join("\n");
}

/** 只用到 findOrigin 一个方法：便于单测注入假 map，也不必在这里复述 Node 的类型 */
export interface OriginLookup {
  findOrigin(lineNumber: number, columnNumber: number): { fileName?: string; lineNumber?: number; columnNumber?: number } | object;
}

/** .map 缓存：一次启动里每个产物只读、只解析一次（首屏文件几百 KB，不会重复付这个钱） */
const mapCache = new Map<string, OriginLookup | null>();

/**
 * 读脚本旁边的 `.map`。
 *
 * 读不到就是 null 并且**记住这个 null**：没有 map 是常态（生产包、或本机还没构建），
 * 不记的话每一帧堆栈都要再撞一次 fs，报错风暴时反而更慢。
 */
export function loadSourceMapFor(scriptPath: string): OriginLookup | null {
  const cached = mapCache.get(scriptPath);
  if (cached !== undefined) return cached;
  let loaded: OriginLookup | null = null;
  try {
    const payload: unknown = JSON.parse(readFileSync(scriptPath + ".map", "utf8"));
    // as：Node 的 SourceMapPayload 要求 file/sourcesContent/names 齐全，而 vite 产出的 map
    // 可能省掉其中几项（例如没开 sourcesContent）。这里只把"确实是对象"当作通过。
    loaded = new SourceMap(payload as ConstructorParameters<typeof SourceMap>[0]);
  } catch {
    loaded = null;
  }
  mapCache.set(scriptPath, loaded);
  return loaded;
}

/**
 * 把一段堆栈文本里所有能还原的帧改写成 `源 <文件>:<行>:<列>`。
 *
 * 改写是**在原帧后面追加**而不是替换：压缩位置本身也留着——它是唯一能证明
 * "这段文本确实来自这个产物"的东西，排除"map 版本和产物对不上"时要用它。
 *
 * @param mapFor 注入点：默认读磁盘上的 .map，测试里换成假表
 */
export function symbolizeStack(text: string, mapFor: (scriptPath: string) => OriginLookup | null = loadSourceMapFor): string {
  return text.replace(FRAME_PATTERN, (frame: string, url: string, line: string, column: string) => {
    let scriptPath: string;
    try {
      scriptPath = fileURLToPath(url);
    } catch {
      return frame;
    }
    const map = mapFor(scriptPath);
    if (map === null) return frame;
    const origin = map.findOrigin(Number(line), Number(column));
    // findOrigin 查不到时回空对象：用 'fileName' in origin 判，比 typeof 断言更直白
    if (!("fileName" in origin) || typeof origin.fileName !== "string" || typeof origin.lineNumber !== "number") {
      return frame;
    }
    const at = origin.lineNumber.toFixed(0) + ":" + (origin.columnNumber ?? 0).toFixed(0);
    return frame + " (源 " + origin.fileName + ":" + at + ")";
  });
}
