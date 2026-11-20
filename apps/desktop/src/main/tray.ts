/**
 * 托盘常驻（HIB-144）。
 *
 * 托盘是"点 × 不退出"的另一半：没有它，关掉的窗口就再也找不回来了。
 * 图标用一段内联 PNG（16×16 品牌暖紫圆点）：这个仓库没有图标资源，
 * 而为了一个圆点去装图片库、或者引入构建期生成图标的步骤都不划算。
 * 将来有真正的多尺寸 .ico/.icns 时，把 createIcon 换成读文件即可，其余逻辑不动。
 */

import { Menu, Tray, nativeImage } from "electron";

/** 16×16 RGBA PNG：暖紫（brand-500 #ac61dd）圆点，1px 抗锯齿边，四周留 1px 透明 */
const TRAY_ICON_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAdklEQVR42mNYk3iXAQuWWJN4N2pN4t1qKI6CimGoxaZx7prEu/9x4LnoBiFrtlyTePcJHs0w/ASqFsUACSI1IxsigWzAXBI0I3uHAWb7fzKxBAM0hMk1IIoBGk3kGlBNFQMo9gLFgUhxNFIlIVGclKmSmcjKzgDSY5qXG1UaPwAAAABJRU5ErkJggg==";

export interface TrayHandlers {
  /** 把最近那扇窗口拎到眼前（隐藏/最小化/已关闭都算）；一扇都没有就新建 */
  open(): void;
  /** 开一扇新窗口：与渲染器的 Ctrl+Shift+N 走同一个主进程入口（ADR-0012） */
  newWindow(): void;
  /** 打开窗口并把光标放进输入框——"新建一条对话"要动渲染器的会话树，那不属于外壳职责 */
  newChat(): void;
  /** 真退出：调用方负责置 isQuitting，否则 close 处理器会把这次退出也拦成"收进托盘" */
  quit(): void;
}

function createIcon(): Electron.NativeImage {
  const icon = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_PNG, "base64"));
  // macOS 菜单栏是模板色：不给这个标记，彩色圆点在深色菜单栏上会显得脏
  if (process.platform === "darwin") icon.setTemplateImage(true);
  return icon;
}

/**
 * 托盘菜单模板（**不含** Menu.buildFromTemplate 那一步）。
 *
 * 抽出来是因为它就是托盘的全部产品语义——有哪几项、什么顺序、点下去调哪个 handler——
 * 而真托盘在无头环境里起不来：不抽的话"托盘点「新建窗口」到底开出什么"只能读代码相信。
 * 模板是纯数据，tray.spec.ts 直接断言它；createTray 拿到的仍是同一份。
 */
export function buildTrayMenu(handlers: TrayHandlers): Electron.MenuItemConstructorOptions[] {
  // 顺序按"用户多常点"排：「打开」永远第一，然后是「新建窗口」「新建对话」——
  // 三件事都是"我想要一块新的地方"，只是层级不同
  return [
    { label: "打开 HiBot", click: handlers.open },
    { label: "新建窗口", click: handlers.newWindow },
    { label: "新建对话", click: handlers.newChat },
    { type: "separator" },
    { label: "退出 HiBot", click: handlers.quit },
  ];
}

export function createTray(handlers: TrayHandlers): Tray | null {
  try {
    const tray = new Tray(createIcon());
    tray.setToolTip("HiBot");
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenu(handlers)));
    // 双击 = 打开，和系统托盘里其它应用的肌肉记忆一致
    tray.on("double-click", handlers.open);
    return tray;
  } catch (error) {
    // 托盘挂了不是致命错误：没有图标就当普通应用用（Linux 无状态栏、资源耗尽的机器都会抛）
    console.warn("[hibot] 托盘创建失败，本次按无托盘运行", error);
    return null;
  }
}
