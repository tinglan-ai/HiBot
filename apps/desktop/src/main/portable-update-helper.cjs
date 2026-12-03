const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function waitForExit(pid) {
  const start = Date.now();
  while (Date.now() - start < 30000) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`wait-pid timeout: ${pid}`);
}

async function main() {
  const [installDir, stagingDir, backupDir, dataDir, pidText, pendingFile, logFile, tempRoot, restartExecutable] = process.argv.slice(2);
  const pid = Number(pidText);
  let stage = "validate";
  try {
    if (!installDir || !stagingDir || !backupDir || !dataDir || !Number.isInteger(pid) || !pendingFile || !logFile || !tempRoot) throw new Error("invalid helper arguments");
    const target = path.resolve(installDir);
    if (target.toLowerCase() === path.resolve(dataDir).toLowerCase()) throw new Error("installDir equals HIBOT_HOME");
    if (!(await exists(path.join(target, "HiBot.exe"))) || !(await exists(path.join(target, "resources", "app.asar")))) throw new Error("portable layout incomplete");
    if (/(^|[\\/])Program Files(?: \(x86\))?([\\/]|$)/i.test(target)) throw new Error("traditional install directory");
    if ((await fs.readdir(target)).some((name) => /^uninstall/i.test(name))) throw new Error("traditional installer layout");
    await waitForExit(pid);
    stage = "backup";
    await fs.rename(target, backupDir);
    stage = "replace";
    await fs.rename(stagingDir, target);
    stage = "launch";
    const child = spawn(process.execPath, [restartExecutable || path.join(target, "HiBot.exe")], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    await fs.rm(pendingFile, { force: true });
    // Windows may lock the old and new executables. Keep the backup until the new process exits.
    const cleanup = spawn(process.execPath, [
      "-e",
      "const fs=require('node:fs/promises');const root=process.argv[1],pid=Number(process.argv[2]);const wait=async()=>{while(true){try{process.kill(pid,0)}catch{break}await new Promise(r=>setTimeout(r,500))}await fs.rm(root,{recursive:true,force:true}).catch(()=>{});process.exit(0)};void wait()",
      backupDir,
      child.pid,
    ], { detached: true, stdio: "ignore" });
    cleanup.unref();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (stage === "replace" || stage === "launch") {
      await fs.rm(path.resolve(installDir), { recursive: true, force: true }).catch(() => undefined);
      if (await exists(backupDir)) await fs.rename(backupDir, installDir).catch(() => undefined);
    }
    await fs.rm(pendingFile, { force: true }).catch(() => undefined);
    await fs.writeFile(logFile, `${new Date().toISOString()} stage=${stage} reason=${reason}\n`).catch(() => undefined);
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    process.exitCode = 1;
  }
}

void main();
