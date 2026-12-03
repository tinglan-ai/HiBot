import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createUpdateRoutes } from "../../../../packages/host/src/routes/update.js";
import { detectInstallLayout } from "./portable-update.js";

const helper = fileURLToPath(new URL("./portable-update-helper.cjs", import.meta.url));

function digest(contents: Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

function u16(value: number): Buffer {
  const result = Buffer.alloc(2);
  result.writeUInt16LE(value);
  return result;
}

function u32(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function portableZip(version: string): Buffer {
  const packageJson = Buffer.from(JSON.stringify({ version }));
  const asarHeader = Buffer.from(JSON.stringify({ files: { "package.json": { offset: "0", size: packageJson.length } } }));
  const asar = Buffer.concat([u32(asarHeader.length + 8), u32(asarHeader.length), asarHeader, packageJson]);
  const files: Array<[string, Buffer]> = [["HiBot.exe", Buffer.from(`fake executable ${version}`)], ["resources/app.asar", asar]];
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const [name, contents] of files) {
    const filename = Buffer.from(name);
    const compressed = deflateRawSync(contents);
    const checksum = crc32(contents);
    const localHeader = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(8), u16(0), u16(0), u32(checksum),
      u32(compressed.length), u32(contents.length), u16(filename.length), u16(0), filename,
    ]);
    local.push(localHeader, compressed);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(8), u16(0), u16(0), u32(checksum),
      u32(compressed.length), u32(contents.length), u16(filename.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), filename,
    ]));
    offset += localHeader.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(directory.length), u32(offset), u16(0)]);
  return Buffer.concat([...local, directory, end]);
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
      await waitForFile(started);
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

  it("downloads a local manifest and ZIP, applies it through the real helper, and starts v1", async () => {
    const root = await mkdtemp(join(tmpdir(), "hibot-http-helper-"));
    const install = join(root, "HiBot Portable with spaces");
    const data = join(root, "isolated HIBOT_HOME");
    const stagingRoot = join(root, "staging");
    const backup = join(root, "backup");
    const helperTemp = join(root, "helper-temp");
    const started = join(root, "launched-version.txt");
    const sentinel = Buffer.from([0, 1, 2, 255, 10, 13]);
      const zip = portableZip("1.0.1");
    const sha512 = createHash("sha512").update(zip).digest("base64");
    const server = createServer((req, res) => {
      if (req.url === "/stable/latest-portable.yml") {
        res.end(`version: 1.0.1\npath: HiBot-1.0.1-win-x64-portable.zip\nsha512: ${sha512}\nsize: ${zip.length}\n`);
      } else if (req.url === "/stable/HiBot-1.0.1-win-x64-portable.zip") {
        res.end(zip);
      } else {
        res.writeHead(404).end();
      }
    });
    let oldProcess: ReturnType<typeof spawn> | undefined;

    try {
      await mkdir(join(install, "resources"), { recursive: true });
      await mkdir(data, { recursive: true });
      await mkdir(join(root, "v1", "resources"), { recursive: true });
      await writeFile(join(install, "HiBot.exe"), "v0 executable");
      await writeFile(join(install, "resources", "app.asar"), "v0 archive");
      await writeFile(join(data, "sentinel.bin"), sentinel);
      const testRunner = join(root, "HiBot-test-runner.cjs");
      await writeFile(testRunner, `require("node:fs").writeFileSync(${JSON.stringify(started)}, "v1")`);
      await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("HTTP server did not bind");
      const feedUrl = `http://127.0.0.1:${address.port}`;

      let oldPid = 0;
      const app = createUpdateRoutes({
        dataDir: data,
        version: "1.0.0",
        applyUpdate: async ({ setupPath }) => {
          expect(await detectInstallLayout(install, data)).toMatchObject({ state: "portable" });
          const stagingDir = join(stagingRoot, "new");
          await mkdir(stagingDir, { recursive: true });
          execFileSync(join(process.cwd(), "../../scripts/vendor/7za.exe"), ["x", setupPath, `-o${stagingDir}`, "-y"], { stdio: "ignore" });
          await writeFile(join(data, "update-pending.json"), "pending");
          const child = spawn(process.execPath, [
            helper,
            install,
            stagingDir,
            backup,
            data,
            String(oldPid),
            join(data, "update-pending.json"),
            join(data, "update-error.log"),
            helperTemp,
            testRunner,
          ], { detached: true, stdio: "ignore" });
          child.unref();
        },
      });

      const saved = await app.request("/v1/update/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ feedUrl, channel: "stable", manifestFile: "latest-portable.yml" }),
      });
      expect(saved.status).toBe(200);
      const downloaded = await app.request("/v1/update/download", { method: "POST" });
      const downloadResult: unknown = await downloaded.json();
      expect(downloadResult).toMatchObject({ state: "downloaded", version: "1.0.1" });

      oldProcess = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 500)"], { stdio: "ignore" });
      if (oldProcess.pid === undefined) throw new Error("failed to start old process");
      oldPid = oldProcess.pid;
      const applied = await app.request("/v1/update/apply", { method: "POST" });
      expect(applied.status).toBe(202);
      await waitForFile(started);
      expect(await readFile(started, "utf8")).toBe("v1");
      expect(await readFile(join(install, "HiBot.exe"), "utf8")).toBe("fake executable 1.0.1");
      expect(await readFile(join(data, "sentinel.bin"))).toEqual(sentinel);
      await expect(readFile(join(data, "update-pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(data, "update-error.log"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      oldProcess?.kill();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  });
});

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await readFile(path);
      return;
    } catch {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
  }
  throw new Error("timed out waiting for helper-launched v1");
}
