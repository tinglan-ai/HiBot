import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import {
  API_PREFIX,
  makeProblem,
  type UpdateCheckResult,
  type UpdateSettings,
} from "@hibot/protocol";
import { downloadUpdate } from "../update-download.js";
import { clearReady, hashFile, readReady, writeReady } from "../update-apply.js";
import { decideUpdateCheck, parseLatestYml, resolveChannelUrl } from "../update.js";
import { validatePortableZip } from "../update-zip.js";

/**
 * 自动更新的路由（M3 收尾）。
 *
 * 四段：读设置 → 检查 → 下载并校验 → 交给安装器装。
 *
 * 安装这一段**不由宿主自己做**：宿主可能跑在 CLI 模式（没有 Electron、没有安装器），
 * 所以它只写一条"待装标记"再调注入进来的 applyUpdate。标记由安装器读，它才真正覆盖文件。
 * 这样"更新"和"首次安装"走的是同一套安装器代码——少一套会漂移的实现。
 *
 * 依赖通过参数注入，与 routes/budget.ts 同一套写法：路由只读配置、不自己造。
 */
export interface UpdateRouteDeps {
  /** 数据目录：更新设置与其它本机配置放在一起 */
  dataDir: string;
  /** 当前应用版本，宿主从 package.json 注入 */
  version: string;
  /**
   * 启动安装器并退出。
   *
   * 宿主自己不能 spawn：它可能跑在 CLI 模式里，不知道自己在哪个进程模型。
   * **待装标记由这个回调的实现来写**——它才知道装到哪个目录、自己的 pid 是多少。
   * 路由只负责"这个包能不能装"，不负责"怎么装"。
   */
  applyUpdate?: (input: { setupPath: string; version: string }) => Promise<void>;
}

/**
 * 检查更新的超时。
 *
 * 内网源可能慢，但界面不该无限转圈：8 秒足够覆盖一个慢 nginx，又不会让用户
 * 以为点下去没反应。超时是"不可用"三态之一，不是错误弹窗。
 */
export const UPDATE_CHECK_TIMEOUT_MS = 8_000;

/** 更新设置文件。故意与 providers 配置分开：换网关不该顺手改掉更新源 */
export function updateSettingsPath(dataDir: string): string {
  return join(dataDir, "update.json");
}

/**
 * 读更新设置。
 *
 * 坏 JSON / 坏字段一律退回默认值（没配源）：一个损坏的配置文件不该让设置面板打不开，
 * 而"没配源"本身就是合法状态——检查会如实说"还没填更新源"。
 */
export function readUpdateSettings(dataDir: string): UpdateSettings {
  const legacyEmpty: UpdateSettings = { feedUrl: "", channel: "stable" };
  try {
    const raw: unknown = JSON.parse(readFileSync(updateSettingsPath(dataDir), "utf8"));
    if (typeof raw !== "object" || raw === null) return legacyEmpty;
    const record = raw as Record<string, unknown>;
    return {
      feedUrl: typeof record["feedUrl"] === "string" ? record["feedUrl"] : legacyEmpty.feedUrl,
      channel: record["channel"] === "beta" ? "beta" : "stable",
      ...(typeof record["manifestFile"] === "string" ? { manifestFile: record["manifestFile"] } : {}),
    };
  } catch {
    return legacyEmpty;
  }
}

/** 原子写：先写临时文件再 rename，中途被杀不会留下半个 JSON */
export function writeUpdateSettings(dataDir: string, next: UpdateSettings): void {
  mkdirSync(dataDir, { recursive: true });
  const target = updateSettingsPath(dataDir);
  const temp = `${target}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2), "utf8");
  renameSync(temp, target);
}

/**
 * PUT 的入参校验。
 *
 * 这是信任边界：更新源是"能被装上任意代码"的地址，所以只收 http/https，
 * 并且**允许留空**（= 不检查）。空串而非 400：没配源是一个合法状态，
 * 用户第一次打开面板时不该被一个他还没填的字段挡住。
 */
export function parseUpdateSettings(
  raw: unknown,
): { ok: true; settings: UpdateSettings } | { ok: false; detail: string } {
  if (typeof raw !== "object" || raw === null) return { ok: false, detail: "要给出更新设置。" };
  const record = raw as Record<string, unknown>;
  const feedRaw = record["feedUrl"];
  if (typeof feedRaw !== "string") return { ok: false, detail: "更新源要填地址（不填就留空）。" };
  const feedUrl = feedRaw.trim();
  if (feedUrl !== "") {
    let url: URL;
    try {
      url = new URL(feedUrl);
    } catch {
      return { ok: false, detail: "更新源不是合法地址，要 http:// 或 https:// 开头。" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, detail: "更新源只能是 http:// 或 https:// 开头。" };
    }
  }
  const channel = record["channel"];
  if (channel !== "stable" && channel !== "beta") {
    return { ok: false, detail: "通道只能是 stable（稳定）或 beta（内测）。" };
  }
  const manifestFile = record["manifestFile"];
  if (manifestFile !== undefined && (typeof manifestFile !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.yml$/i.test(manifestFile))) {
    return { ok: false, detail: "清单文件名不合法" };
  }
  return { ok: true, settings: { feedUrl, channel, ...(typeof manifestFile === "string" ? { manifestFile } : {}) } };
}

function timeoutDetail(): string {
  const seconds = Math.round(UPDATE_CHECK_TIMEOUT_MS / 1000);
  return `更新源没有响应（超过 ${seconds} 秒）`;
}

/**
 * 检查更新：三态里**永远不抛**。
 *
 * 网络失败、404、清单损坏全部落成 unavailable + 一句人话：调用方（界面）只需要
 * 按 state 画，不需要 try/catch 一个"检查更新"按钮。
 */
export async function checkForUpdate(
  settings: UpdateSettings,
  current: string,
): Promise<UpdateCheckResult> {
  if (settings.feedUrl === "") {
    return { state: "unavailable", current, reason: "还没填更新源，先到设置里填一个地址" };
  }
  let manifestUrl: string;
  try {
    manifestUrl = resolveChannelUrl(settings.feedUrl, settings.channel, settings.manifestFile ?? "latest.yml");
  } catch {
    return { state: "unavailable", current, reason: "更新源地址拼不出清单地址" };
  }

  let response: Response;
  try {
    response = await fetch(manifestUrl, { signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS) });
  } catch (error) {
    // AbortSignal.timeout 抛的是英文 DOMException；界面要的是人话
    if (error instanceof Error && error.name === "TimeoutError") {
      return { state: "unavailable", current, reason: timeoutDetail() };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { state: "unavailable", current, reason: `连不上更新源：${detail}` };
  }

  if (!response.ok) {
    return { state: "unavailable", current, reason: `更新源返回 HTTP ${response.status}` };
  }
  const text = await response.text().catch(() => "");
  const parsed = parseLatestYml(text);
  if (!parsed.ok) return { state: "unavailable", current, reason: parsed.detail };
  return decideUpdateCheck({
    current,
    channel: settings.channel,
    feedUrl: settings.feedUrl,
    manifest: parsed.manifest,
  });
}

export function createUpdateRoutes(deps: UpdateRouteDeps): Hono {
  const routes = new Hono();

  /**
   * 读设置 + 当前版本。
   *
   * 版本一起给：界面要显示"你现在是 0.1.0"，而版本只在宿主手里（package.json），
   * 让渲染器自己再读一遍就会是第二份真相。
   */
  routes.get(`${API_PREFIX}/update/settings`, (c) =>
    c.json({ settings: readUpdateSettings(deps.dataDir), current: deps.version }),
  );

  routes.put(`${API_PREFIX}/update/settings`, async (c) => {
    const parsed = parseUpdateSettings(await c.req.json().catch(() => null));
    if (!parsed.ok) return c.json(makeProblem("VALIDATION_FAILED", { detail: parsed.detail }), 400);
    writeUpdateSettings(deps.dataDir, parsed.settings);
    return c.json({ settings: parsed.settings, current: deps.version });
  });

  /** 检查更新。单独一条而不是并进 settings：它会真的发一次网络请求，不该被面板轮询带出来 */
  routes.get(`${API_PREFIX}/update/check`, async (c) => {
    const settings = readUpdateSettings(deps.dataDir);
    return c.json(await checkForUpdate(settings, deps.version));
  });

  /**
   * 下载并校验更新包（不安装）。
   *
   * 刻意**不接受任何请求体**：下载地址、版本、摘要全部由宿主自己重新读配置、重新拉清单得到。
   * 让客户端传 URL，宿主就成了一个"能下载任意地址"的代理（SSRF 的经典入口）；
   * 让客户端传摘要，等于让门卫自己填通行证号——校验就白做了。
   */
  routes.post(`${API_PREFIX}/update/download`, async (c) => {
    const settings = readUpdateSettings(deps.dataDir);
    if (settings.feedUrl === "") {
      return c.json({ state: "unavailable", reason: "还没填更新源，先到设置里填一个地址" });
    }
    const check = await checkForUpdate(settings, deps.version);
    if (check.state === "unavailable") return c.json({ state: "unavailable", reason: check.reason });
    if (check.state === "up-to-date") {
      return c.json({ state: "unavailable", reason: "已经是最新版本，没有可下载的更新" });
    }
    let fileName = "";
    try {
      fileName = decodeURIComponent(new URL(check.downloadUrl).pathname.split("/").pop() ?? "");
    } catch {
      fileName = "";
    }
    const result = await downloadUpdate({
      version: check.version,
      fileName,
      sha512: check.sha512,
      ...(check.size === undefined ? {} : { size: check.size }),
      downloadUrl: check.downloadUrl,
      targetDir: join(deps.dataDir, "downloads"),
    });
    // 只有真的落盘且摘要对得上才记"待装"。记录与文件是两份，所以要一起写：
    // 只写记录不写文件，apply 会去装一个不存在的路径；反过来则永远没人认领那个文件
    if (result.state === "downloaded") {
      if (result.path.toLowerCase().endsWith(".zip")) {
        const zipCheck = await validatePortableZip(result.path, result.version);
        if (!zipCheck.ok) {
          await clearReady(deps.dataDir);
          await rm(result.path, { force: true }).catch(() => undefined);
          return c.json({ state: "rejected", version: result.version, reason: zipCheck.reason });
        }
      }
      await writeReady(deps.dataDir, {
        version: result.version,
        path: result.path,
        sha512: check.sha512,
        downloadedAt: new Date().toISOString(),
      });
    } else if (result.state === "rejected") {
      await clearReady(deps.dataDir);
    }
    return c.json(result);
  });

  /**
   * 装（应用更新）。
   *
   * 同样**不接受请求体**：装哪个文件由宿主自己从待装记录里读，再由磁盘重算一次摘要。
   * 让客户端传路径，这个接口就成了"执行任意程序"的入口。
   */
  routes.post(`${API_PREFIX}/update/apply`, async (c) => {
    const ready = await readReady(deps.dataDir);
    if (ready === null) {
      return c.json({ state: "unavailable", reason: "还没有下载好的更新包，先点「下载」" });
    }
    if (deps.applyUpdate === undefined) {
      return c.json({
        state: "unavailable",
        reason: "这个运行方式不能自动更新（宿主是单独启动的）。请手动运行下载好的安装包。",
      });
    }

    // 下载完成到点安装之间，文件可能被杀毒软件隔离、被用户删掉、或被换成别的程序
    let digest: string;
    try {
      digest = await hashFile(ready.path);
    } catch {
      await clearReady(deps.dataDir);
      return c.json({ state: "unavailable", reason: "下载好的安装包不见了，重新下载一次" });
    }
    if (digest !== ready.sha512) {
      await clearReady(deps.dataDir);
      return c.json({
        state: "unavailable",
        reason: "安装包和下载时对不上（可能被替换过），已清掉记录，请重新下载",
      });
    }

    try {
      if (!ready.path.toLowerCase().endsWith(".zip")) {
        await clearReady(deps.dataDir);
        return c.json({ state: "unavailable", reason: "此运行方式仅支持便携 ZIP 自动更新，请手动安装下载的更新包" });
      }
      await deps.applyUpdate({ setupPath: ready.path, version: ready.version });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return c.json({ state: "unavailable", reason: `启动安装器失败：${detail}` });
    }
    return c.json(
      { state: "applying", version: ready.version, message: "便携更新助手已启动，应用将退出并完成更新" },
      202,
    );
  });

  return routes;
}
