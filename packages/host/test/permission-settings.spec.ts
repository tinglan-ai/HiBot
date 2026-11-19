import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";
import { permissionPath, readGlobalTier, writeGlobalTier } from "../src/config.js";
import type { PermissionSettings } from "@hibot/protocol";

/**
 * 全局权限档位（设置 → 权限）落盘与生效。
 *
 * 这一支的旧债是"界面能选「完全」但没人能改全局上限"：Bot 设置里只能干看着
 * 「选它不会生效」。补上出口的同时必须守住两条不变量：
 *   1. **默认仍是工作区**——升级上来的用户不会因为这次改动被放宽；
 *   2. **坏配置往更严的方向降**（null → 调用方退回启动参数），
 *      绝不能出现"文件写坏了反而让应用进了完全档"。
 */

/** 每个用例一个独立临时目录：permission.json 的位置就是 dataDir，串了就测不出东西 */
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "hibot-perm-"));
}

/** async + await：Hono 的 request() 类型是 Response | Promise<Response>，await 一次才收成单一类型 */
async function putTier(app: Parameters<typeof createSession>[0], global: unknown): Promise<Response> {
  return await app.request("/v1/settings/permission", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ global }),
  });
}

describe("permission.json 的读写", () => {
  it("没配过返回 null：调用方退回启动参数（默认工作区），不是自己猜一个档", () => {
    expect(readGlobalTier(tempDir())).toBeNull();
  });

  it("坏 JSON 返回 null：宁可回到默认档，也不猜文件里本来想写什么", () => {
    const dir = tempDir();
    writeFileSync(permissionPath(dir), '{"global": "full"', "utf8");
    expect(readGlobalTier(dir)).toBeNull();
  });

  it("值不认识一律 null：god / 大写 FULL / 半截 ful 都不许被当成完全档", () => {
    const dir = tempDir();
    for (const value of ["god", "FULL", "ful", "full ", 1, null]) {
      writeFileSync(permissionPath(dir), JSON.stringify({ global: value }), "utf8");
      expect(readGlobalTier(dir), `值 ${JSON.stringify(value)} 不该被认`).toBeNull();
    }
    // 根节点不是对象（数组、字符串）同样不认
    writeFileSync(permissionPath(dir), '"full"', "utf8");
    expect(readGlobalTier(dir)).toBeNull();
  });

  it("原子写：写完读得回来，且不留下 .tmp 半截文件", () => {
    const dir = tempDir();
    writeGlobalTier(dir, "full");
    expect(readGlobalTier(dir)).toBe("full");
    expect(JSON.parse(readFileSync(permissionPath(dir), "utf8"))).toEqual({ global: "full" });
    expect(existsSync(`${permissionPath(dir)}.tmp`)).toBe(false);
  });
});

describe("GET /v1/settings/permission", () => {
  it("默认工作区 + source=default：没说这就是用户设的", async () => {
    const { app, db } = makeHost({ dataDir: tempDir() });
    const body = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as PermissionSettings;
    expect(body).toEqual({ global: "workspace", ceiling: "workspace", source: "default" });
    db.close();
  });

  it("配置里写了完全：启动就是完全，source 说清它是用户设的", async () => {
    const dir = tempDir();
    writeGlobalTier(dir, "full");
    const { app, db } = makeHost({ dataDir: dir });
    const body = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as PermissionSettings;
    expect(body).toEqual({ global: "full", ceiling: "full", source: "config" });
    db.close();
  });

  it("配置坏了：退回启动参数（工作区），不会被坏文件拖进完全档", async () => {
    const dir = tempDir();
    writeFileSync(permissionPath(dir), '{"global":"god"}', "utf8");
    const { app, db } = makeHost({ dataDir: dir });
    const body = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as PermissionSettings;
    // 坏值 = 没配过：默认档是工作区，而不是"文件里写了什么就用什么"
    expect(body).toEqual({ global: "workspace", ceiling: "workspace", source: "default" });
    db.close();
  });
});

describe("PUT /v1/settings/permission", () => {
  it("写完之后 GET 反映新值，source 变成 config，而且真的落了盘", async () => {
    const dir = tempDir();
    const { app, db } = makeHost({ dataDir: dir });

    const res = await putTier(app, "readonly");
    expect(res.status).toBe(200);
    // 回包直接给最终形状：界面不必再拉一次，也就不存在"按钮说成功、列表还是旧值"
    expect(await res.json()).toEqual({ global: "readonly", ceiling: "readonly", source: "config" });

    const after = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as PermissionSettings;
    expect(after).toEqual({ global: "readonly", ceiling: "readonly", source: "config" });
    // 只改内存是不够的：重启后要还是这个值
    expect(readGlobalTier(dir)).toBe("readonly");
    db.close();
  });

  it("非法值 400：档位和文件都不动（一颗脏值都不许进 permission.json）", async () => {
    const dir = tempDir();
    const { app, db } = makeHost({ dataDir: dir });

    for (const bad of ["god", "FULL", "", 42, null, undefined]) {
      const res = await putTier(app, bad);
      expect(res.status, `值 ${JSON.stringify(bad)} 该被拒`).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION_FAILED");
    }

    const after = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as PermissionSettings;
    expect(after.global).toBe("workspace");
    expect(after.source).toBe("default");
    expect(existsSync(permissionPath(dir))).toBe(false);
    db.close();
  });

  /**
   * 写不进去的时候必须 500 且**不动内存**。
   *
   * 反过来（先改内存再写盘）在磁盘满、目录只读这类情况下会出现
   * "界面说已生效、重启后打回原样"——而用户刚刚为了放宽权限读了一整屏代价。
   * 这里用"permission.json 是个目录"造出写失败：rename 到目录上一定失败。
   */
  it("写盘失败返回 500，档位保持不变（不许出现'说已生效、重启就没了'）", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "permission.json"));
    const { app, db } = makeHost({ dataDir: dir });

    const res = await putTier(app, "full");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { code: string }).code).toBe("INTERNAL");

    const after = (await (await app.request("/v1/settings/permission", { headers: auth })).json()) as PermissionSettings;
    expect(after).toEqual({ global: "workspace", ceiling: "workspace", source: "default" });
    db.close();
  });

  it("请求体根本不是 JSON 也 400，而不是 500", async () => {
    const { app, db } = makeHost({ dataDir: tempDir() });
    const res = await app.request("/v1/settings/permission", {
      method: "PUT",
      headers: auth,
      body: "档位改成完全",
    });
    expect(res.status).toBe(400);
    db.close();
  });
});

describe("改完当场生效（不用重启）", () => {
  /**
   * 这条是整个支线的验收点：以前全局档位是启动时的常量，用户改了 Bot 档位也没用、
   * 改了全局也没入口。现在 PUT 之后**下一条消息**就得按新档跑——
   * 所以这里在同一个宿主实例里连发两条一模一样的消息，中间只加一次 PUT。
   *
   * 用 run_command 而不是写文件：工作区档下 echo hi 直接执行（不弹审批），
   * 只读档下它连审批都不该弹、直接判死（decide 的 tier.too_low）。
   */
  it("把全局改成只读：同一句话从能跑变成被拒", async () => {
    const provider = scriptedProvider([
      [...toolCallEvents("call-1", "run_command", { command: "echo hi" }), ...textEvents("跑完了")],
      [...toolCallEvents("call-2", "run_command", { command: "echo hi" }), ...textEvents("跑不动了")],
    ]);
    const { app, messages, db } = makeHost({ provider, dataDir: tempDir() });
    const sessionId = await createSession(app);

    const send = async (id: string): Promise<Response> =>
      await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "跑个命令", clientMessageId: id }),
      });

    const toolStatus = (index: number): string | undefined => {
      const assistant = messages.listBySession(sessionId).filter((m) => m.role === "assistant")[index];
      const part = assistant?.parts.find((p) => p.kind === "tool_call");
      return (JSON.parse(part?.content ?? "{}") as { status?: string }).status;
    };

    expect((await send("p-1")).status).toBe(200);
    expect(toolStatus(0)).not.toBe("denied");

    expect((await putTier(app, "readonly")).status).toBe(200);

    expect((await send("p-2")).status).toBe(200);
    expect(toolStatus(1)).toBe("denied");
    db.close();
  });

  it("反向也成立：只读改成完全之后，同一句话不再被拒", async () => {
    const provider = scriptedProvider([
      [...toolCallEvents("call-1", "run_command", { command: "echo hi" }), ...textEvents("跑不动")],
      [...toolCallEvents("call-2", "run_command", { command: "echo hi" }), ...textEvents("跑起来了")],
    ]);
    const { app, messages, db } = makeHost({ provider, tier: "readonly", dataDir: tempDir() });
    const sessionId = await createSession(app);

    const send = async (id: string): Promise<Response> =>
      await app.request(`/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "跑个命令", clientMessageId: id }),
      });
    const toolStatus = (index: number): string | undefined => {
      const assistant = messages.listBySession(sessionId).filter((m) => m.role === "assistant")[index];
      const part = assistant?.parts.find((p) => p.kind === "tool_call");
      return (JSON.parse(part?.content ?? "{}") as { status?: string }).status;
    };

    await send("q-1");
    expect(toolStatus(0)).toBe("denied");

    await putTier(app, "full");
    await send("q-2");
    expect(toolStatus(1)).not.toBe("denied");
    db.close();
  });
});
