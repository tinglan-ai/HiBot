import { access, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function waitForProcessExit(pid: number, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const poll = () => {
      try {
        process.kill(pid, 0);
      } catch {
        resolvePromise();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error(`等待进程 ${pid} 退出超时`));
        return;
      }
      setTimeout(poll, 250);
    };
    poll();
  });
}

export type InstallLayout =
  | { state: "portable"; installDir: string }
  | { state: "rejected"; reason: string };

async function probeWritable(target: string): Promise<boolean> {
  const probe = join(target, `.hibot-write-${process.pid}`);
  try {
    await writeFile(probe, "");
    await rm(probe, { force: true });
    return true;
  } catch {
    await rm(probe, { force: true }).catch(() => undefined);
    return false;
  }
}

export async function detectInstallLayout(
  installDir: string,
  dataDir: string,
  canWrite: (target: string) => Promise<boolean> = probeWritable,
): Promise<InstallLayout> {
  const target = resolve(installDir);
  if (target.toLowerCase() === resolve(dataDir).toLowerCase()) return { state: "rejected", reason: "应用目录不能与用户数据目录相同" };
  if (/(^|\\)Program Files(?: \(x86\))?(\\|$)/i.test(target)) return { state: "rejected", reason: "传统安装目录不支持便携自动更新，请手动安装更新包" };
  try {
    await access(join(target, "HiBot.exe"), constants.F_OK | constants.W_OK);
    await access(join(target, "resources", "app.asar"), constants.F_OK | constants.W_OK);
    const names = await readdir(target);
    if (names.some((name) => /^uninstall/i.test(name))) return { state: "rejected", reason: "检测到传统安装器目录，请手动安装更新包" };
    if (!(await canWrite(target))) return { state: "rejected", reason: "应用目录不可写，请手动解压更新包覆盖后重启" };
    return { state: "portable", installDir: target };
  } catch {
    return { state: "rejected", reason: "应用目录不完整或不可写，请手动解压更新包覆盖后重启" };
  }
}

export async function replacePortableDirectory(input: {
  installDir: string;
  extractedDir: string;
  dataDir: string;
  backupDir: string;
  version: string;
  pid: number;
  waitForExit: (pid: number) => Promise<void>;
  launch: (exePath: string) => Promise<void>;
}): Promise<void> {
  const layout = await detectInstallLayout(input.installDir, input.dataDir);
  if (layout.state !== "portable") throw new Error(layout.reason);
  await input.waitForExit(input.pid);
  await mkdir(dirname(input.backupDir), { recursive: true });
  let stage = "backup";
  try {
    await rm(input.backupDir, { recursive: true, force: true });
    await rename(layout.installDir, input.backupDir);
    stage = "replace";
    await rename(input.extractedDir, layout.installDir);
    stage = "launch";
    await input.launch(join(layout.installDir, "HiBot.exe"));
    stage = "cleanup";
    await rm(input.backupDir, { recursive: true, force: true });
  } catch (error) {
    if (stage !== "backup") await rm(layout.installDir, { recursive: true, force: true });
    await rename(input.backupDir, layout.installDir).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`portable-replace ${stage} failed for ${input.version}: ${detail}`, { cause: error });
  }
}
