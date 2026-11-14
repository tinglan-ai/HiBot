let node_path = require("node:path");
let electron = require("electron");
let _hibot_host = require("@hibot/host");
// src/main/index.ts
if (process.platform === "win32") electron.app.setAppUserModelId("com.hibot.app");
var host;
var mainWindow;
/**
* 把 { origin, token } 安全地交给渲染器。
* 不走 argv（会被其它进程看到），走 preload 的 additionalArguments + contextBridge。
*/
function bootstrapArgs() {
	if (!host) return [];
	return [`--hibot-origin=${host.origin}`, `--hibot-token=${host.token}`];
}
function createWindow() {
	mainWindow = new electron.BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 960,
		minHeight: 600,
		show: false,
		backgroundColor: "#faf7f5",
		titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
		webPreferences: {
			preload: (0, node_path.join)(__dirname, "../preload/index.js"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: false,
			additionalArguments: bootstrapArgs()
		}
	});
	mainWindow.once("ready-to-show", () => mainWindow?.show());
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		electron.shell.openExternal(url);
		return { action: "deny" };
	});
	if (process.env.ELECTRON_RENDERER_URL) mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
	else mainWindow.loadFile((0, node_path.join)(__dirname, "../renderer/index.html"));
}
if (!electron.app.requestSingleInstanceLock()) electron.app.quit();
else {
	electron.app.on("second-instance", () => {
		if (!mainWindow) return;
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.focus();
	});
	electron.app.whenReady().then(async () => {
		host = await (0, _hibot_host.startHost)();
		createWindow();
		electron.app.on("activate", () => {
			if (electron.BrowserWindow.getAllWindows().length === 0) createWindow();
		});
	});
	electron.app.on("window-all-closed", () => {
		if (process.platform !== "darwin") electron.app.quit();
	});
	electron.app.on("before-quit", () => {
		host?.close();
	});
}
