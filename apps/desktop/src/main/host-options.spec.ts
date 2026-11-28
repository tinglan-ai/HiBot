import type { SecretBox } from "@hibot/host";
import { describe, expect, it } from "vitest";
import { createHostStartOptions } from "./host-options.js";

/** 内存密钥盒：单测只关心"被原样传下去"，不需要真实加密。 */
function memorySecretBox(): SecretBox {
  return { kind: "memory", encrypt: (plain) => plain, decrypt: (payload) => payload };
}

/** 不捕获任何变量的空更新回调：提到模块层，避免每次调用都重建。 */
const noopApplyUpdate = async () => {};

describe("createHostStartOptions", () => {
  it("把桌面端真实版本原样注入（host 的 current 就来自这里，不能被默认值顶掉）", () => {
    const secretBox = memorySecretBox();

    // 用非默认版本验证：传什么就给什么，绝不回落成 startHost 的默认 "0.1.0"
    const options = createHostStartOptions({ version: "0.1.1", secretBox, applyUpdate: noopApplyUpdate });

    expect(options.version).toBe("0.1.1");
  });

  it("桌面端当前版本 0.1.0 时也如实注入，与默认值恰好相等但不是靠默认", () => {
    const options = createHostStartOptions({
      version: "0.1.0",
      secretBox: memorySecretBox(),
      applyUpdate: noopApplyUpdate,
    });

    expect(options.version).toBe("0.1.0");
    expect(options).toHaveProperty("version");
  });

  it("secretBox 与 applyUpdate 原样随版本一起传给宿主，不丢字段", async () => {
    const secretBox = memorySecretBox();
    let received: { setupPath: string; version: string } | null = null;
    const applyUpdate = async (input: { setupPath: string; version: string }) => {
      received = input;
    };

    const options = createHostStartOptions({ version: "0.2.0", secretBox, applyUpdate });

    expect(options.secretBox).toBe(secretBox);
    expect(options.applyUpdate).toBe(applyUpdate);
    await options.applyUpdate?.({ setupPath: "C:\\setup.exe", version: "0.2.0" });
    expect(received).toEqual({ setupPath: "C:\\setup.exe", version: "0.2.0" });
  });
});
