import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("./portable-update-helper.cjs", import.meta.url));

function digest(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

describe("portable update helper process", () => {
  it("waits for v0 to exit, replaces the directory with v1, launches v1, and preserves user data", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibot-helper-integration-"));
    const install = join(root, "HiBot Portable with spaces");
    const staging = join(root, "staging", "new");
    const backup = join(root, "backup");
    const data = join(root, "isolated HIBOT_HOME");
    const pending = join(data, "update-pending.json");
    const log = join(data, "update-error.log");
    const started = join(root, "launched-version.txt");
    const sentinel = Buffer.from([0, 1, 2, 255, 10, 13]);
    let oldProcess: ReturnType<typeof spawn> | undefined;

    try {
      await Promise.all([
        mkdir(join(install, "resources"), { recursive: true }),
        mkdir(join(staging, "resources"), { recursive: true }),
        mkdir(data, { recursive: true }),
      ]);
      await writeFile(join(install, "HiBot.exe"), "v0 executable");
      await writeFile(join(install, "resources", "app.asar"), "v0 archive");
      await writeFile(join(staging, "HiBot.exe"), "v1 executable");
      await writeFile(join(staging, "resources", "app.asar"), "v1 archive");
      const testRunner = join(root, "HiBot-test-runner.cjs");
      await writeFile(testRunner, `require("node:fs").writeFileSync(${JSON.stringify(started)}, "v1")`);
      await writeFile(join(data, "sentinel.bin"), sentinel);
      await writeFile(pending, "pending");

      oldProcess = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 500)"], { stdio: "ignore" });
      if (oldProcess.pid === undefined) throw new Error("failed to start old process");
      const result = await new Promise<{ code: number | null; stderr: string }>((resolvePromise, reject) => {
        const child = spawn(process.execPath, [
          helper,
          install,
          staging,
          backup,
          data,
          String(oldProcess?.pid),
          pending,
          log,
          join(root, "helper-temp"),
          testRunner,
        ], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (code) => resolvePromise({ code, stderr }));
      });

      expect(result).toEqual({ code: 0, stderr: "" });
      expect(await readFile(started, "utf8")).toBe("v1");
      expect(await readFile(join(install, "HiBot.exe"), "utf8")).toBe("v1 executable");
      expect(await readFile(join(data, "sentinel.bin"))).toEqual(sentinel);
      expect(digest(await readFile(join(data, "sentinel.bin")))).toBe(digest(sentinel));
      expect(await readFile(join(install, "resources", "app.asar"), "utf8")).toBe("v1 archive");
      await expect(readFile(pending)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(log)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(install, "HiBot.exe"), "utf8")).toBe("v1 executable");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
    } finally {
      oldProcess?.kill();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  });
});
