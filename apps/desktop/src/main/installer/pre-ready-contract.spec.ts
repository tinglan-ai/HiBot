import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const installerDir = dirname(fileURLToPath(import.meta.url));
const mainDir = join(installerDir, "..");

function source(relativePath: string): string {
  return readFileSync(join(mainDir, relativePath), "utf8");
}

describe("installer pre-ready contracts", () => {
  it("keeps pre-ready APIs in the synchronous entry branch and catches import failures", () => {
    const index = source("index.ts");
    const importPosition = index.indexOf('import("./installer/main.js")');
    expect(importPosition).toBeGreaterThanOrEqual(0);
    expect(index.indexOf('app.setAppUserModelId("com.hibot.installer")')).toBeLessThan(importPosition);
    expect(index.indexOf("app.disableHardwareAcceleration()", importPosition)).toBe(-1);
    expect(index).toContain("app.disableHardwareAcceleration();");
    expect(index.slice(importPosition)).toMatch(/\.catch\s*\(/);
  });

  it("does not move pre-ready APIs back into installer/main.ts", () => {
    const installer = source("installer/main.ts");
    expect(installer).not.toContain("disableHardwareAcceleration");
    expect(installer).not.toContain("enableSandbox");
  });

  it("starts runInstaller error handling before readPending", () => {
    const installer = source("installer/main.ts");
    const runInstaller = installer.indexOf("export async function runInstaller");
    const readPending = installer.indexOf("await readPending", runInstaller);
    const tryStart = installer.indexOf("try {", runInstaller);

    expect(runInstaller).toBeGreaterThanOrEqual(0);
    expect(readPending).toBeGreaterThan(runInstaller);
    expect(tryStart).toBeGreaterThan(runInstaller);
    expect(tryStart).toBeLessThan(readPending);
  });
});
