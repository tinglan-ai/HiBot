import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectInstallLayout, replacePortableDirectory } from "./portable-update.js";

const roots: string[] = [];

async function layout(): Promise<{ root: string; app: string; data: string; next: string; backup: string }> {
  const root = await mkdtemp(join(tmpdir(), "hibot-portable-"));
  roots.push(root);
  const app = join(root, "HiBot Portable");
  const data = join(root, "user-data");
  const next = join(root, "next");
  const backup = join(root, "temp", "backup");
  await mkdir(join(app, "resources"), { recursive: true });
  await mkdir(join(next, "resources"), { recursive: true });
  await mkdir(data);
  await writeFile(join(app, "HiBot.exe"), "v0");
  await writeFile(join(app, "resources", "app.asar"), "v0");
  await writeFile(join(next, "HiBot.exe"), "v1");
  await writeFile(join(next, "resources", "app.asar"), "v1");
  await writeFile(join(data, "keep.db"), "keep");
  return { root, app, data, next, backup };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("portable update layout and replacement", () => {
  it("replaces the portable folder and leaves user data untouched", async () => {
    const paths = await layout();
    await replacePortableDirectory({
      installDir: paths.app,
      extractedDir: paths.next,
      dataDir: paths.data,
      backupDir: paths.backup,
      version: "1.0.0",
      pid: 1,
      waitForExit: async () => undefined,
      launch: async () => undefined,
    });
    expect(await readFile(join(paths.app, "HiBot.exe"), "utf8")).toBe("v1");
    expect(await readFile(join(paths.data, "keep.db"), "utf8")).toBe("keep");
  });

  it("restores the old directory when launching the replacement fails", async () => {
    const paths = await layout();
    await expect(replacePortableDirectory({
      installDir: paths.app,
      extractedDir: paths.next,
      dataDir: paths.data,
      backupDir: paths.backup,
      version: "1.0.0",
      pid: 1,
      waitForExit: async () => undefined,
      launch: async () => { throw new Error("launch failed"); },
    })).rejects.toThrow("launch failed");
    expect(await readFile(join(paths.app, "HiBot.exe"), "utf8")).toBe("v0");
    expect(await readFile(join(paths.data, "keep.db"), "utf8")).toBe("keep");
  });

  it("does not replace the original when backup creation fails", async () => {
    const paths = await layout();
    await expect(replacePortableDirectory({
      installDir: paths.app,
      extractedDir: paths.next,
      dataDir: paths.data,
      backupDir: join(paths.app, "backup-conflict"),
      version: "1.0.0",
      pid: 1,
      waitForExit: async () => undefined,
      launch: async () => undefined,
    })).rejects.toThrow();
    expect(await readFile(join(paths.app, "HiBot.exe"), "utf8")).toBe("v0");
  });

  it("restores the old directory when replacing the staged directory fails", async () => {
    const paths = await layout();
    await rm(paths.next, { recursive: true, force: true });
    await expect(replacePortableDirectory({
      installDir: paths.app,
      extractedDir: paths.next,
      dataDir: paths.data,
      backupDir: paths.backup,
      version: "1.0.0",
      pid: 1,
      waitForExit: async () => undefined,
      launch: async () => undefined,
    })).rejects.toThrow("replace failed");
    expect(await readFile(join(paths.app, "HiBot.exe"), "utf8")).toBe("v0");
  });

  it("rejects incomplete, install-like and data-directory layouts", async () => {
    const paths = await layout();
    expect(await detectInstallLayout(paths.data, paths.data)).toMatchObject({ state: "rejected" });
    expect(await detectInstallLayout(join(paths.root, "missing"), paths.data)).toMatchObject({ state: "rejected" });
    const installerDir = join(paths.root, "Program Files", "HiBot");
    await mkdir(join(installerDir, "resources"), { recursive: true });
    await writeFile(join(installerDir, "HiBot.exe"), "x");
    await writeFile(join(installerDir, "resources", "app.asar"), "x");
    expect(await detectInstallLayout(installerDir, paths.data)).toMatchObject({ state: "rejected" });
  });

  it("accepts paths containing spaces and rejects read-only directories with manual guidance", async () => {
    const paths = await layout();
    expect(await detectInstallLayout(paths.app, paths.data)).toMatchObject({ state: "portable" });
    const result = await detectInstallLayout(paths.app, paths.data, async () => false);
    expect(result).toMatchObject({ state: "rejected" });
    if (result.state === "rejected") expect(result.reason).toContain("手动解压");
    expect(await readFile(join(paths.app, "HiBot.exe"), "utf8")).toBe("v0");
  });
});
