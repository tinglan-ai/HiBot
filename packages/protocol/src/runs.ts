import { z } from "zod";

/**
 * 「撤销这一轮」（B0 文件历史）。
 *
 * 一轮 = 一个 run_id（就是这一轮回合的 attempt）。撤销按 run 回放：
 * 有备份的恢复回去、本轮新建的删掉、软链与目录以及当初没备份成的如实报出来。
 *
 * 为什么预览和撤销是两个接口：撤销会动磁盘上的文件，界面上必须先列出"要动哪些、
 * 是恢复还是删除、有几个撤不回来"，用户点头之后才允许发那一下。把清单塞进撤销的响应里
 * 就晚了——那时文件已经改回去了。
 */

/**
 * 一个文件接下来会怎么被处理。
 *
 * restore / delete 是"会真的动它"；skip 是"撤销不会碰它，而且它回不来"——
 * 软链、目录、以及当初复制失败的那几个都落在这里。skip 单独成态而不是并进 delete：
 * 用户要能一眼看出"这几个我救不回来"，而不是以为删掉就等于恢复。
 */
export const RunFileAction = z.enum(["restore", "delete", "skip"]);
export type RunFileAction = z.infer<typeof RunFileAction>;

export const RunFile = z.object({
  /** 绝对路径：界面直接显示，不转相对路径（用户要能复制到终端里用） */
  path: z.string(),
  action: RunFileAction,
  /** skip 的原因（「软链」「目录」「当时没能备份：磁盘满」）；其余为 null */
  reason: z.string().nullable(),
});
export type RunFile = z.infer<typeof RunFile>;

/**
 * 撤销前的清单。
 *
 * 没有记录时宿主回 404（而不是空清单）：空清单会让界面画出"这一轮没有改动"，
 * 而真相是这个 run 根本不在文件历史里（老数据、或这一轮没碰过文件）。
 */
export const RunPreview = z.object({
  runId: z.string(),
  files: RunFile.array(),
});
export type RunPreview = z.infer<typeof RunPreview>;

/** 撤销没撤成的一个文件。原因要原话给用户看，不能只说"部分失败" */
export const RevertFailure = z.object({
  path: z.string(),
  reason: z.string(),
});
export type RevertFailure = z.infer<typeof RevertFailure>;

/**
 * 撤销的结果。
 *
 * 三块分开列，不合并成"处理了 N 个"：恢复了几个、删了几个、哪几个没成，是用户
 * 复盘时要分别确认的三件事。failedFiles 非空时界面必须明说"这几个没回来"，
 * 已经成功的那些不许回滚——半截撤销比不撤销更难收拾。
 */
export const RunRevertResult = z.object({
  /** 被恢复（用备份覆盖回去）的绝对路径 */
  restored: z.string().array(),
  /** 本轮新建、已被删掉的绝对路径 */
  removed: z.string().array(),
  /** 没撤成的（软链、目录、当初没备份成），各带原因 */
  failedFiles: RevertFailure.array(),
  /**
   * 这次撤销自己留下的 run_id（撤销前先把当前内容记了进去）。
   *
   * 界面拿它再调一次撤销就是"撤销这次撤销"——误点一次不至于不可挽回。
   * "没撤成任何文件"时它仍然是有效的 run（记的是现场），所以总是返回。
   */
  undoRunId: z.string(),
});
export type RunRevertResult = z.infer<typeof RunRevertResult>;
