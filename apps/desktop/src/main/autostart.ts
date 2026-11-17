/**
 * 开机自启（HIB-144）。
 *
 * 只有两个动作，但都容易写错：
 * 1. 读状态必须问系统，不能只看 ui.json。用户在任务管理器/系统设置里关掉后，
 *    ui.json 里那句 "launchAtLogin": true 就成了假话，面板会显示一个不存在的开关状态。
 * 2. 启动参数里带 --hidden：自启是为了"已经在那儿"，不是为了开机抢一次焦点。
 *    真正的"只到托盘"由 main/index.ts 读这个参数决定。
 *
 * 开发态注意：process.execPath 是 electron.exe，注册项会指向一个不带应用路径的 Electron。
 * 这是 dev 下 setLoginItemSettings 的固有行为，打包后（安装版 exe）才准。别当成 bug 去"修"。
 */

import { app } from "electron";

/** 自启时带上的参数；main/index.ts 用它判断"这次启动只到托盘" */
export const AUTOSTART_ARG = "--hidden";

export function isAutostartEnabled(): boolean {
  try {
    // args 必须和设置时一致：Windows 下据它匹配已有的启动项，不一致会读出一个永远 false 的状态
    return app.getLoginItemSettings({ args: [AUTOSTART_ARG] }).openAtLogin;
  } catch (error) {
    console.warn("[hibot] 读取开机自启状态失败", error);
    return false;
  }
}

export type AutostartOutcome = { ok: true } | { ok: false; error: string };

export function setAutostart(enabled: boolean): AutostartOutcome {
  try {
    app.setLoginItemSettings({ openAtLogin: enabled, args: [AUTOSTART_ARG] });
    return { ok: true };
  } catch (error) {
    // 组策略或商店版权限可能直接拒绝。写失败必须让面板说出来，不能静默
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
