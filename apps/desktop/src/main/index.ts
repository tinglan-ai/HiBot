/**
 * 启动分流。
 *
 * 打包后的 Electron 永远加载 resources/app.asar 的 package.json 主入口：
 * 给命令行传另一个路径是不生效的（实测过，会照常跑主程序）。所以安装器
 * 只能从这里分流，不能靠 Setup.exe 指定入口文件。
 *
 * 为什么必须分在最前面：安装器不该抢主程序的单实例锁。用户完全可能正开着
 * HiBot，又去双击了一次新下载的安装包——那时候安装器要能起来，而不是
 * 被"已经有一个实例在运行"挡掉然后静默退出。
 */
import { app, dialog } from "electron";
import { createStartupLog } from "./startup-log.js";

const INSTALL_MODE = process.argv.includes("--install-mode");
/** 从"设置 → 应用"里点卸载，走的是注册表里登记的这条命令 */
const UNINSTALL_MODE = process.argv.includes("--uninstall-mode");

// 主进程被打包成 CJS，不能用顶层 await；这里用 then 形态。
// 时序上仍然早于 app.whenReady()：动态 import 只排一个微任务，
// 而 ready 至少要等一轮事件循环，两个分支都赶得上。
if (INSTALL_MODE || UNINSTALL_MODE) {
  app.setAppUserModelId("com.hibot.installer");
  app.disableHardwareAcceleration();
  void import("./installer/main.js")
    .then((module) => module.runInstaller({ uninstall: UNINSTALL_MODE }))
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      const startupLog = createStartupLog();
      startupLog.stage("crash", {
        kind: "installer-startup",
        message: detail,
        stack: error instanceof Error ? error.stack ?? "" : "",
      });
      console.error("[hibot] installer startup failed", error);
      dialog.showErrorBox("HiBot 安装器启动失败", `${detail}\n\n启动日志：${startupLog.file}`);
      app.exit(1);
    });
} else {
  void import("./app.js");
}
