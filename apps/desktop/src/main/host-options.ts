import type { SecretBox, StartHostOptions } from "@hibot/host";

/** 构造 startHost 参数所需的输入：桌面端把真实版本、密钥盒与更新回调注入宿主。 */
export interface HostStartOptionsInput {
  /** 桌面端真实版本（app.getVersion()，真相源是 package.json 的 version） */
  version: string;
  secretBox: SecretBox;
  applyUpdate: (input: { setupPath: string; version: string }) => Promise<void>;
}

/**
 * 构造传给 `startHost` 的参数。
 *
 * 版本必须由桌面端用 `app.getVersion()` 注入：`startHost` 的默认值是 `"0.1.0"`，
 * 不注入的话 `/v1/update/*` 返回的 `current` 永远是 `0.1.0`，即使升级到新版本
 * 也会一直提示有更新。这里把"版本随参数一起传给宿主"这件事抽成纯函数，
 * 以便单测在不启动 Electron、不造假环境的前提下验证版本传递逻辑。
 */
export function createHostStartOptions(input: HostStartOptionsInput): StartHostOptions {
  return {
    secretBox: input.secretBox,
    version: input.version,
    applyUpdate: input.applyUpdate,
  };
}
