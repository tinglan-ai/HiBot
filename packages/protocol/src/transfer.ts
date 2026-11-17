/**
 * 数据导出 / 导入（M3「可靠」）。
 *
 * 本轮新建的接缝。导出包必须是"别的工具读得懂"的格式（A3 已拍板：Markdown + JSON），
 * 所以这里定义的形状要稳定、可版本化，且**不包含任何密钥明文**。
 */

/** 导出包的格式版本。读的时候版本不认识就拒绝，不要去猜字段 */
export const EXPORT_FORMAT_VERSION = 1;

/**
 * 导出范围。
 *
 * - `full`：Bot、会话、消息、任务、审批历史、审计、用量，全都在
 * - `config`：只有配置（Bot 人格与档位、网关地址与模型名、ui 偏好），**不含会话历史**
 *
 * 两种范围都不含密钥：`full` 里连 keyId 都不带，导入到另一台机器必须重配密钥。
 */
export type ExportScope = "full" | "config";

export interface ExportRequest {
  scope: ExportScope;
}

/** 导出包里每张表的形状就是协议里已有的 DTO；这里只定义"包"本身 */
export interface ExportBundleMeta {
  formatVersion: number;
  scope: ExportScope;
  /** 导出时刻（毫秒） */
  exportedAt: number;
  /** 产出它的版本，便于导入端判断兼容 */
  appVersion: string;
  /** 各表行数，导入前给用户看"这一包有什么" */
  counts: Record<string, number>;
}

export interface ImportResult {
  meta: ExportBundleMeta;
  /** 每张表实际写入的行数 */
  imported: Record<string, number>;
  /** 跳过的行数与原因（例如同名 Bot 已存在） */
  skipped: { table: string; reason: string; count: number }[];
}
