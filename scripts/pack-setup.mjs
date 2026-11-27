#!/usr/bin/env node
/**
 * 把 electron-builder 的 win-unpacked 目录打成可双击的 Setup.exe。
 *
 * 为什么不用 electron-builder 自带的 nsis target：
 * NSIS 的安装界面是 Win32 对话框，换不掉控件样式。这个产品要的是自绘界面，
 * 所以走 "7z 自解压壳 + 主程序自己的安装器" 这条路——
 * 壳只负责把文件解到临时目录，然后运行 HiBot.exe --install-mode，
 * 真正的安装界面由主程序那份 Electron 渲染（见 src/main/installer/）。
 *
 * 体积代价：只多一个安装器入口（约 10KB），不额外打一份 Electron 运行时。
 *
 * 用法：
 *   node scripts/pack-setup.mjs                # 用已有的 dist/win-unpacked
 *   node scripts/pack-setup.mjs --pack         # 先跑 electron-builder --dir 再打
 */
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DESKTOP = path.join(ROOT, "apps", "desktop");
const DIST = path.join(DESKTOP, "dist");
const UNPACKED = path.join(DIST, "win-unpacked");
const VENDOR = path.join(HERE, "vendor");
const SFX = path.join(VENDOR, "7zSD.sfx");
const SEVEN_ZIP = path.join(VENDOR, "7za.exe");

function fail(message) {
  console.error(`打包失败：${message}`);
  process.exit(1);
}

function version() {
  const pkg = JSON.parse(readFileSync(path.join(DESKTOP, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || pkg.version === "") fail("apps/desktop/package.json 里没有 version");
  return pkg.version;
}

function sha256Of(file) {
  const hash = createHash("sha256");
  hash.update(readFileSync(file));
  return hash.digest("hex");
}

function humanSize(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const wantsPack = process.argv.includes("--pack");
if (wantsPack) {
  // 走 shell：Windows 上 corepack 是 .cmd，execFileSync 直接找 exe 会 ENOENT
  console.log("→ electron-vite build");
  execSync("corepack pnpm exec electron-vite build", { cwd: DESKTOP, stdio: "inherit", shell: true });
  console.log("→ electron-builder --win --dir");
  execSync("corepack pnpm exec electron-builder --win --dir", {
    cwd: DESKTOP,
    stdio: "inherit",
    shell: true,
  });
}

if (!existsSync(UNPACKED)) fail(`找不到 ${UNPACKED}，先跑 pnpm --filter @hibot/desktop package:dir 或加 --pack`);
if (!existsSync(SFX)) fail(`缺 7zSD.sfx（${SFX}）。见 scripts/vendor/README.md`);
if (!existsSync(SEVEN_ZIP)) fail(`缺 7za.exe（${SEVEN_ZIP}）。见 scripts/vendor/README.md`);

const ver = version();
/*
 * 缓存 payload：试自解压配置（GUIMode / Progress 这些）时只需要重新拼接，
 * 不必每次重压 366MB。--reuse 就是复用上一次的缓存。
 */
const payload = path.join(DIST, "payload.7z");
const reuse = process.argv.includes("--reuse") && existsSync(payload);
const output = path.join(DIST, `HiBot-Setup-${ver}.exe`);

try {
  if (reuse) {
    console.log("→ 复用已有 payload.7z");
  } else {
    /*
     * 在 win-unpacked 里面打包、写不带目录前缀的相对路径。
     * 从外面打 ./win-unpacked/* 的话，解压出来会多一层 win-unpacked 目录，
     * 壳启动 HiBot.exe 时就找不到文件了。
     */
    console.log("→ 压缩 payload（约 1-4 分钟，取决于磁盘）");
    rmSync(payload, { force: true });
    execFileSync(
      SEVEN_ZIP,
      ["a", "-t7z", "-mx=7", "-mmt=on", "-y", payload, "*"],
      { cwd: UNPACKED, stdio: ["ignore", "ignore", "inherit"] },
    );
  }

  /*
   * 自解压壳的配置。
   *
   * GUIMode=2：解压阶段不显示 7z 自己的窗口。那是个 Win32 进度条，
   * 正是这一版要避开的观感；代价是这几秒没有反馈（在文档里写清了）。
   * RunProgram：解压完成后启动安装器。--install-mode 是主程序入口的分流开关。
   */
  const config = [
    ";!@Install@!UTF-8!",
    `Title="HiBot ${ver}"`,
    'RunProgram="HiBot.exe --install-mode"',
    // GUIMode=2 与 Progress=no 一起给：只给前一条实测仍弹了 7z 自己的解压窗口
    'GUIMode="2"',
    'Progress="no"',
    'ExtractTitle="正在准备安装…"',
    ";!@InstallEnd@!",
    "",
  ].join("\r\n");
  const configBuf = Buffer.from(config, "utf8");

  /*
   * 给自解压壳换上我们自己的图标。
   *
   * 壳是别人编译好的 exe，默认图标是 7z 的。rcedit 直接改它的 PE 图标资源，
   * 文件会从 103KB 涨到 215KB（图标资源比壳自身的代码还大），但不影响它解压——
   * 实测改完之后仍然正常解出 366MB 并启动安装器。
   *
   * 改的是临时副本，vendor 里的原始壳不动：那个文件的 sha256 写在 README 里，
   * 它是"上游来的东西"，被就地改过就说不清是什么了。
   */
  let sfxPath = SFX;
  const iconPath = path.join(DESKTOP, "build", "icon.ico");
  const rcedit = path.join(VENDOR, "rcedit.exe");
  if (existsSync(iconPath) && existsSync(rcedit)) {
    const iconedSfx = path.join(tmpdir(), `7zSD-iconed-${process.pid}.sfx`);
    copyFileSync(SFX, iconedSfx);
    execFileSync(rcedit, [iconedSfx, "--set-icon", iconPath], { stdio: "ignore" });
    sfxPath = iconedSfx;
  } else {
    console.log("！缺 build/icon.ico 或 rcedit.exe，安装包会用 7z 默认图标");
  }

  console.log("→ 拼接自解压壳");
  const sfxBuf = readFileSync(sfxPath);
  const payloadBuf = readFileSync(payload);
  mkdirSync(DIST, { recursive: true });
  writeFileSync(output, Buffer.concat([sfxBuf, configBuf, payloadBuf]));

  const size = statSync(output).size;
  console.log("");
  console.log(`产物：${path.relative(ROOT, output)}`);
  console.log(`体积：${humanSize(size)}（未压缩目录 ${humanSize(dirSize(UNPACKED))}）`);
  console.log(`sha256：${sha256Of(output)}`);
  console.log("");
  console.log("注意：未签名。首次运行会弹 SmartScreen「未知发布者」，这是当前已知边界。");
} finally {
  // payload.7z 留着：它是"复用"的凭据，体积和安装包相当，放进 dist 不进仓库
  // 带图标的壳是临时副本，留在 %TEMP% 里等系统清理
}

function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}
