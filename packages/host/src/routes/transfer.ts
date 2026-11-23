import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import {
  API_PREFIX,
  EXPORT_MAX_BYTES,
  makeProblem,
  type ExportUiPrefs,
  type ImportResult,
} from "@hibot/protocol";
import { createTransferRepo, type MemoryService } from "@hibot/store";
import { readProvidersConfig } from "../config.js";
import type { AgentsRepo } from "../ports.js";
import {
  buildExportBundle,
  parseImportBundle,
  toAuditCsv,
  toImportInput,
} from "../export.js";
import type { UsageRepo } from "../usage.js";

/**
 * 数据导出 / 导入与审计导出（M3「可靠」）。
 *
 * 本轮新建的接缝：挂载点已经在 buildApp 里，具体实现由导出这一支补在这个文件里。
 * 单独一个文件的理由：导出要读所有仓储，但不需要 buildApp 里那些回合级的闭包状态，
 * 混在 app.ts 里只会让它继续涨。
 *
 * 三条接口共用一条硬线：**导出包里没有任何密钥**。用户在界面上永远只看到"导出完成"，
 * 而包里一旦带上 keyId 或尾号，它就会跟着邮件、网盘、群聊散出去。
 */
export interface TransferRouteDeps {
  /** 数据目录：网关地址与 ui 偏好都从这里读（密钥在 secrets/ 下，不碰） */
  dataDir: string;
  /** 应用版本，写进包元数据 */
  version: string;
  /** 导出读、导入写的落库侧 */
  transfer: ReturnType<typeof createTransferRepo>;
  /** 用量：导出时按天聚合，不导原始事件 */
  usage: UsageRepo;
  /** Bot 列表：导入后要按名字把记忆文件挂回新 id 上 */
  agents: AgentsRepo;
  /**
   * 长期记忆。不传 = 这台机器上没开记忆功能（老库/测试），导出包与导入都不带它。
   *
   * 记忆是**文件**不是表：它在导入事务之外，所以写它有自己的一条规矩（见下面那段注释）。
   */
  memory?: MemoryService;
}

/** 字节数而不是字符数：50MB 的上限是给磁盘和 JSON.parse 定的，中文一个字占三字节 */
function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 读界面偏好（<dataDir>/ui.json）。
 *
 * 写它的是 Electron 主进程（main/ui-prefs.ts），宿主只读。坏文件、缺字段一律当"没有":
 * 导出配置时把默认值当成用户的选择写进包里，换台电脑会看到一堆用户没选过的开关。
 */
function readUiPrefs(dataDir: string): ExportUiPrefs | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dataDir, "ui.json"), "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  return {
    closeToTray: record["closeToTray"] !== false,
    launchAtLogin: record["launchAtLogin"] === true,
    rememberWindow: record["rememberWindow"] !== false,
    theme: record["theme"] === "dark" ? "dark" : "light",
  };
}

export function createTransferRoutes(deps: TransferRouteDeps): Hono {
  const routes = new Hono();

  /**
   * 导出。scope 缺省是 full，写错值直接拒：猜 scope 的结果是用户点了"只导配置"
   * 却把自己的聊天记录一起发出去。
   */
  routes.get(`${API_PREFIX}/export`, (c) => {
    const requested = c.req.query("scope");
    if (requested !== undefined && requested !== "full" && requested !== "config") {
      return c.json(
        makeProblem("VALIDATION_FAILED", { detail: `scope 只能是 full 或 config，收到的是 ${requested}。` }),
        400,
      );
    }
    const scope = requested === "config" ? "config" : "full";

    const bundle = buildExportBundle({
      scope,
      appVersion: deps.version,
      exportedAt: Date.now(),
      snapshot: deps.transfer.snapshot(),
      providers: readProvidersConfig(deps.dataDir),
      ui: readUiPrefs(deps.dataDir),
      usage: deps.usage.list(),
      // 记忆跟着 Bot 走：不带它的导出包换台机器就是"同事还在、它忘了你说过什么"
      ...(deps.memory === undefined ? {} : { memoryOf: (agentId: string) => deps.memory?.read(agentId).markdown ?? "" }),
    });

    const body = JSON.stringify(bundle, null, 2);
    if (byteLength(body) > EXPORT_MAX_BYTES) {
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: `这个库导出来有 ${Math.round(byteLength(body) / 1024 / 1024)}MB，超过 50MB 上限。导出不是备份工具：先删掉一些久远的会话再试。`,
        }),
        400,
      );
    }
    return c.body(body, 200, {
      "content-type": "application/json; charset=utf-8",
      // 文件名固定 ASCII：中文进 filename 在各家系统里编码不一致，会变成乱码
      "content-disposition": 'attachment; filename="hibot-export.json"',
    });
  });

  /**
   * 导入。合并，不覆盖：同名 Bot 跳过、id 冲突时新建 id、一条现有数据都不删。
   *
   * 整段在一个事务里完成（见 store 的 importBundle）：中途失败就整体回滚，
   * 用户不会看到"一半的对话"——那种半套数据比彻底失败更难收拾。
   */
  routes.post(`${API_PREFIX}/import`, async (c) => {
    const text = await c.req.text();
    if (byteLength(text) > EXPORT_MAX_BYTES) {
      return c.json(
        makeProblem("VALIDATION_FAILED", { detail: "这个文件超过 50MB，不是 HiBot 的导出包能有的体积。" }),
        400,
      );
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return c.json(
        makeProblem("VALIDATION_FAILED", { detail: "这个文件不是合法的 JSON，可能选错了文件或者拷坏了。" }),
        400,
      );
    }

    const parsed = parseImportBundle(raw);
    if (!parsed.ok) {
      return c.json(makeProblem("VALIDATION_FAILED", { detail: parsed.error }), 400);
    }

    const providers = readProvidersConfig(deps.dataDir);
    const bundle = parsed.bundle;
    const skipped: ImportResult["skipped"] = [];
    try {
      const outcome = deps.transfer.importBundle(toImportInput(bundle, providers));
      skipped.push(...outcome.skipped);

      /**
       * 记忆：写在导入事务**之后**，因为它是文件不是表，事务回滚管不到它。
       *
       * 两条规矩：
       * 1. **本地已经有记忆的 Bot 一律不写**——"合并不覆盖"这条口径对整个包都成立，
       *    记忆尤其不能例外：覆盖掉的是用户自己记的东西，而且没有任何撤销入口；
       * 2. 只有"包里有、本地这个 Bot 一个条目都没有"时才落盘。
       *
       * 包里有记忆但不写的情况要在结果里说清，否则用户会以为搬过来了。
       */
      let memoriesWritten = 0;
      const memorySkipped: string[] = [];
      if (deps.memory !== undefined) {
        const idByName = new Map(deps.agents.list().map((agent) => [agent.name, agent.id]));
        for (const bot of bundle.bots) {
          const memoryText = bot.memory ?? "";
          if (memoryText.trim() === "") continue;
          const agentId = idByName.get(bot.name);
          if (agentId === undefined) continue;
          if (deps.memory.read(agentId).entries.length > 0) {
            memorySkipped.push(bot.name);
            continue;
          }
          deps.memory.writeMarkdown(agentId, memoryText);
          memoriesWritten += 1;
        }
        if (memorySkipped.length > 0) {
          skipped.push({
            table: "memories",
            count: memorySkipped.length,
            reason: `本地这些同事已经有记忆（${memorySkipped.join("、")}），按"合并不覆盖"没动它们`,
          });
        }
      }

      // 包里带了、但这版导入不写库的表：在结果里逐条说明，不让用户以为它们丢了。
      // 这些数据属于产生它的那台机器（证据链），或者根本还原不回去（按天用量）。
      // 任务台账不在这一列了：任务行与它的步骤/产物现在会被导入（见 store 的 importBundle）
      const notImported: Array<{ table: string; count: number; reason: string }> = [
        {
          table: "providers",
          count: bundle.providers.length,
          reason: "网关不随包走：包里没有密钥，导入后要去「设置 → 网关」重填 API Key",
        },
        { table: "approvals", count: bundle.approvals?.length ?? 0, reason: "审批历史属于产生它的那台机器，不跨机器合并" },
        { table: "audit", count: bundle.audit?.length ?? 0, reason: "审计是这台机器上的证据链，不跨机器合并" },
        { table: "usage", count: bundle.usage?.length ?? 0, reason: "用量是按天聚合的，没有原始事件可以还原" },
      ];
      for (const row of notImported) {
        if (row.count > 0) skipped.push({ table: row.table, reason: row.reason, count: row.count });
      }

      const result: ImportResult = {
        meta: bundle.meta,
        imported: memoriesWritten > 0 ? { ...outcome.imported, memories: memoriesWritten } : outcome.imported,
        skipped,
        // 写进来的每个产物，路径都来自产出它的那台机器（可能不是这台）。用实际写入数而不是
        // 包里声明的数：被跳过的任务连产物一起跳过了，那些路径根本没进库，不该吓用户
        artifactPathsFromOtherMachine: outcome.imported["taskArtifacts"] ?? 0,
      };
      return c.json(result);
    } catch (error) {
      // 事务已经回滚，库里一条都没多。仍然按 400 回：对用户来说这是"这次导入没成"，
      // 不是"服务坏了"——原因写进 detail，它能照着改。
      const reason = error instanceof Error ? error.message : String(error);
      return c.json(
        makeProblem("VALIDATION_FAILED", {
          detail: `导入失败，已整体回滚（库里没有留下半套数据）：${reason}`,
        }),
        400,
      );
    }
  });

  /** 审计 CSV。只放脱敏后的参数预览，完整参数永远不出库（红线 10） */
  routes.get(`${API_PREFIX}/audit.csv`, (c) => {
    return c.body(toAuditCsv(deps.transfer.auditRows()), 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="hibot-audit.csv"',
    });
  });

  return routes;
}
