/**
 * 自动更新（M3 收尾）：本轮只做"检查"这一段。
 *
 * 为什么不一起做下载与安装：未签名的产物装上也会被 SmartScreen 拦、NSIS 要联网工具链，
 * 这台机器上验不了的事不写进文档（见《30-工程/04》§5 与交接文档 §3.1 的诚实边界）。
 * 所以这里只回答一个问题："有没有比我现在更新的版本，它在哪、说明是什么、摘要是什么"。
 *
 * 这里只放跨进程共享的形状与默认值，不放任何运行时依赖。
 */

/** 发布通道。beta 只发内网，公网通道永远只发 stable（《30-工程/04》§5.1） */
export type UpdateChannel = "stable" | "beta";

export interface UpdateSettings {
  /** 更新源根地址（末尾斜杠可有可无）。空串 = 没配，检查会直接说"还没填更新源" */
  feedUrl: string;
  channel: UpdateChannel;
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  feedUrl: "",
  channel: "stable",
};

/** 清单（electron-builder 的 latest.yml）里我们真正用到的那几个字段 */
export interface UpdateManifest {
  version: string;
  /** 相对更新源的文件名（latest.yml 的 path） */
  file: string;
  /** base64 的 sha512。这里只透传：下载落盘时拿它比对，不匹配就拒绝 */
  sha512: string;
  /** 更新说明，清单没写就是空串 */
  notes: string;
  releasedAt: string | null;
}

/**
 * 检查结果三态。
 *
 * 做成可辨识联合而不是"一个对象 + 若干可选字段"：界面按 state 分支就不会漏掉
 * "不可用"这一态——把网络失败画成"已是最新"是这类功能最坏的一种谎。
 */
export type UpdateCheckResult =
  | { state: "up-to-date"; current: string; channel: UpdateChannel }
  | {
      state: "available";
      current: string;
      channel: UpdateChannel;
      /** 源上的最新版本 */
      version: string;
      /** 完整下载地址，由宿主按"源 + 通道目录 + 文件名"拼好，界面不用知道目录规则 */
      downloadUrl: string;
      sha512: string;
      notes: string;
      releasedAt: string | null;
    }
  | { state: "unavailable"; current: string; reason: string };

/**
 * 下载并校验的结果。与检查同构的三态，但语义不同：
 * - downloaded：文件已经落在磁盘上，且摘要与清单一致；
 * - rejected：摘要**不一致**——文件已删掉，绝不留在盘上让人误装；
 * - unavailable：没地址、网络、磁盘等，文件没落盘或没写完。
 *
 * 这里刻意没有 "installing" / "installed"：本版不安装（未签名产物会被 SmartScreen 拦），
 * 装作会安装比不做更糟。
 */
export type UpdateDownloadResult =
  | {
      state: "downloaded";
      version: string;
      /** 落盘后的完整路径 */
      path: string;
      bytes: number;
    }
  | { state: "rejected"; version: string; reason: string }
  | { state: "unavailable"; reason: string };

/**
 * 下载完成后落一条"待装记录"。
 *
 * 为什么不让客户端在安装时把路径传上来：那等于给宿主开了一个"执行任意程序"的口子，
 * 而更新源本来就是能往机器上放文件的地方。装的时候只认这条记录，且要求磁盘上的文件
 * 与记录里的 sha512 仍然一致（防止从下载完成到点安装之间被替换掉）。
 */
export interface UpdateReady {
  version: string;
  path: string;
  /** base64，与清单里的 sha512 同一口径 */
  sha512: string;
  downloadedAt: string;
}

/**
 * 应用更新：启动安装器，让它等主程序退出后原地覆盖，再拉起新版本。
 *
 * 这一版真的会装：复用产品自己的安装器（打包后由 Setup.exe 带 --install-mode 启动的那条路径），
 * 所以更新与首次安装走同一套代码、同一套注册表与快捷方式。未签名带来的 SmartScreen 提示
 * 仍然在（ADR-0007），这一点改不了。
 */
export type UpdateApplyResult =
  | { state: "applying"; version: string; message: string }
  | { state: "unavailable"; reason: string };
