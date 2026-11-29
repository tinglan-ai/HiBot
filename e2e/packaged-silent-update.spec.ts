import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { appRoot } from "./launch.js";

const execFileAsync = promisify(execFile);
const EXE = resolve(appRoot, "dist/win-unpacked/HiBot.exe");
const SOURCE_ASAR = join(appRoot, "dist/win-unpacked/resources/app.asar");

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function waitForClose(child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`HiBot.exe did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(code ?? -1);
    });
  });
}

async function killTree(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }).catch(() => undefined);
}

async function registryKeyExists(key: string): Promise<boolean> {
  return execFileAsync("reg", ["query", key], { windowsHide: true })
    .then(() => true)
    .catch(() => false);
}

test("packaged installer silently replaces a pending update", async () => {
  test.setTimeout(240_000);
  test.skip(!existsSync(EXE), "win-unpacked product is missing; build it before running packaged E2E");
  expect(existsSync(SOURCE_ASAR)).toBe(true);

  const home = mkdtempSync(join(tmpdir(), "hibot-packaged-update-"));
  const fakeProfile = join(home, "profile");
  const fallbackHome = join(fakeProfile, ".hibot");
  const fallbackDb = join(fallbackHome, "hibot.db");
  const oldInstall = join(home, "old-install");
  const targetAsar = join(oldInstall, "resources", "app.asar");
  const pendingPath = join(home, "update-pending.json");
  let installer: ChildProcess | undefined;

  try {
    mkdirSync(join(fakeProfile, "Desktop"), { recursive: true });
    mkdirSync(fallbackHome, { recursive: true });
    writeFileSync(fallbackDb, "default home sentinel", "utf8");
    const fallbackDbBefore = statSync(fallbackDb).mtimeMs;
    mkdirSync(oldInstall, { recursive: true });
    mkdirSync(join(oldInstall, "resources"), { recursive: true });
    writeFileSync(join(oldInstall, "HiBot.exe"), "old executable placeholder", "utf8");
    writeFileSync(targetAsar, "OLD-ASAR", "utf8");

    const exitedChild = spawn(process.execPath, ["-e", ""], { windowsHide: true });
    const pid = exitedChild.pid;
    expect(pid).toBeGreaterThan(0);
    await waitForClose(exitedChild, 10_000);
    expect(pid).toBeGreaterThan(0);
    if (pid === undefined) throw new Error("failed to obtain exited child pid");

    writeFileSync(
      pendingPath,
      JSON.stringify({
        version: "0.1.1",
        installDir: oldInstall,
        pid,
        requestedAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
    installer = spawn(EXE, ["--install-mode", `--user-data-dir=${join(home, "user-data")}`], {
      env: {
        ...env,
        USERPROFILE: fakeProfile,
        HIBOT_HOME: home,
        HIBOT_INSTALLER_NO_SYSTEM: "1",
      },
      windowsHide: true,
      detached: false,
      stdio: "ignore",
    });
    const exitCode = await waitForClose(installer, 180_000);
    expect(exitCode).toBe(0);

    expect(existsSync(pendingPath)).toBe(false);
    expect(sha256(targetAsar)).toBe(sha256(SOURCE_ASAR));
    expect(existsSync(join(oldInstall, "HiBot.exe"))).toBe(true);
    expect(existsSync(join(oldInstall, "locales"))).toBe(true);
    expect(statSync(fallbackDb).mtimeMs).toBe(fallbackDbBefore);
    expect(readFileSync(fallbackDb, "utf8")).toBe("default home sentinel");
    expect(existsSync(join(fallbackHome, "logs"))).toBe(false);
    expect(await registryKeyExists("HKCU\\Software\\Classes\\hibot")).toBe(false);
  } finally {
    await killTree(installer?.pid);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // The process tree cleanup above is best effort on Windows.
    }
  }
});
