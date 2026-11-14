import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 加解密能力。
 *
 * **为什么是接口而不是直接调 safeStorage**：宿主必须能脱离 Electron 运行（ADR-0002），
 * 而 safeStorage 是 Electron API。所以加解密由外壳注入：Electron 主进程注入
 * safeStorage（Windows 走 DPAPI、macOS 走 Keychain），`node dist/cli.mjs` 这种
 * 独立运行只给内存盒。
 */
export interface SecretBox {
  readonly kind: "safeStorage" | "memory";
  /** 返回可落盘的文本（base64） */
  encrypt(plain: string): string;
  decrypt(payload: string): string;
}

/**
 * 内存盒：密钥只在进程生命周期内存在，**不落盘**。
 * 独立运行（CLI / 测试）时用它；代价是重启后要重新配置。
 */
export function createMemorySecretBox(): SecretBox {
  const vault = new Map<string, string>();
  return {
    kind: "memory",
    encrypt(plain) {
      const token = randomUUID();
      vault.set(token, plain);
      return token;
    },
    decrypt(payload) {
      const found = vault.get(payload);
      if (found === undefined) throw new Error("内存盒里没有这个密钥（重启后需要重新配置）");
      return found;
    },
  };
}

export interface SecretStore {
  /** 存一个密钥，返回它的文件名（不含路径）与尾号 */
  put(plain: string): { keyId: string; tail: string };
  /** 取回明文；文件丢了或换了机器解不开都返回 null，绝不抛 */
  get(keyId: string): string | null;
  remove(keyId: string): void;
}

export function createSecretStore(options: { dataDir: string; box: SecretBox }): SecretStore {
  const dir = join(options.dataDir, "secrets");
  const { box } = options;
  /** 内存盒没有文件可放，句柄就放这里（keyId → box 的密文句柄） */
  const memoryHandles = new Map<string, string>();

  return {
    put(plain) {
      const keyId = randomUUID();
      const tail = plain.slice(-4);
      if (box.kind === "memory") {
        memoryHandles.set(keyId, box.encrypt(plain));
        return { keyId, tail };
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${keyId}.bin`), box.encrypt(plain), { encoding: "utf8", mode: 0o600 });
      return { keyId, tail };
    },

    get(keyId) {
      if (box.kind === "memory") {
        const handle = memoryHandles.get(keyId);
        if (handle === undefined) return null;
        try {
          return box.decrypt(handle);
        } catch {
          return null;
        }
      }
      const path = join(dir, `${keyId}.bin`);
      if (!existsSync(path)) return null;
      try {
        return box.decrypt(readFileSync(path, "utf8"));
      } catch {
        // 换了机器/用户账户，DPAPI 解不开——当成"没配过"，让用户重新填
        return null;
      }
    },

    remove(keyId) {
      if (box.kind === "memory") {
        memoryHandles.delete(keyId);
        return;
      }
      const path = join(dir, `${keyId}.bin`);
      if (existsSync(path)) unlinkSync(path);
    },
  };
}
