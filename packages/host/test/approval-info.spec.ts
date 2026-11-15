import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { describeApproval } from "../src/approval-info.js";

/**
 * 审批影响面是纯函数，边界比正常路径更重要：
 * 相对路径要变绝对、坏 JSON 不能把卡片变成空白、没有路径时不能编造。
 */
describe("describeApproval", () => {
  const base = resolve(process.cwd(), "hibot-test-workspace");

  it("delete_path：相对路径解析成绝对路径，删除是高风险", () => {
    const info = describeApproval("delete_path", JSON.stringify({ path: "build", recursive: true }), base);
    expect(info.targetPath).toBe(resolve(base, "build"));
    expect(info.impact).toBe("将删除该路径及其全部内容，无法撤销");
    expect(info.highRisk).toBe(true);
  });

  it("write_file / edit_file：影响面区分备份方式", () => {
    expect(describeApproval("write_file", '{"path":"notes.md"}', base).impact).toBe(
      "将写入/覆盖文件，旧内容会备份到 .backup",
    );
    expect(describeApproval("edit_file", '{"path":"notes.md"}', base).impact).toBe(
      "将修改文件内容，旧内容会备份",
    );
    const write = describeApproval("write_file", '{"path":"notes.md"}', base);
    expect(write.targetPath).toBe(resolve(base, "notes.md"));
    expect(write.highRisk).toBe(false);
  });

  it("run_command：cwd 绝对化并写进影响面；没有 cwd 时指向工作区", () => {
    const withCwd = describeApproval("run_command", '{"command":"npm test","cwd":"packages/app"}', base);
    expect(withCwd.targetPath).toBe(resolve(base, "packages/app"));
    expect(withCwd.impact).toBe(
      `将在 ${resolve(base, "packages/app")} 执行命令，可能修改工作区文件或访问网络`,
    );
    expect(withCwd.highRisk).toBe(true);

    /**
     * 没有 cwd 时**仍然要给出路径**：命令会在宿主的工作区里跑，那就是它的目标。
     *
     * 以前这里是 null，界面于是没有可复制的路径——而命令类审批恰恰是最该被
     * 复核的一类。用户想核对"它到底在哪个目录里跑"时，不能只给他一句"当前工作区"。
     */
    const withoutCwd = describeApproval("run_command", '{"command":"npm test"}', base);
    expect(withoutCwd.targetPath).toBe(resolve(base));
    expect(withoutCwd.impact).toContain(resolve(base));
    expect(withoutCwd.highRisk).toBe(true);
  });

  it("read_file 读取密钥文件也要标高风险", () => {
    const info = describeApproval("read_file", '{"path":".env"}', base);
    expect(info.targetPath).toBe(resolve(base, ".env"));
    expect(info.impact).toBe("将读取文件内容并发送给模型");
    expect(info.highRisk).toBe(true);
  });

  it("系统目录即使只是读写也要标高风险", () => {
    const systemPath = process.platform === "win32" ? "C:\\Windows\\System32\\drivers\\etc\\hosts" : "/etc/hosts";
    const info = describeApproval("write_file", JSON.stringify({ path: systemPath }), base);
    expect(info.targetPath).toBe(systemPath);
    expect(info.highRisk).toBe(true);
  });

  it("search_files / list_dir 是扫描工作区", () => {
    expect(describeApproval("search_files", '{"query":"TODO"}', base).impact).toBe("将扫描工作区文件");
    expect(describeApproval("list_dir", '{"path":"."}', base).impact).toBe("将扫描工作区文件");
  });

  it("坏 JSON 与无路径：不编造路径，仍给工具级影响面", () => {
    const broken = describeApproval("delete_path", "{不是 JSON", base);
    expect(broken.targetPath).toBeNull();
    expect(broken.impact).toBe("将删除该路径及其全部内容，无法撤销");
    expect(broken.highRisk).toBe(true);

    const noPath = describeApproval("read_file", '{"encoding":"utf8"}', base);
    expect(noPath.targetPath).toBeNull();
    expect(noPath.impact).toBe("将读取文件内容并发送给模型");
  });

  it("未知工具给通用文案，不泄漏参数内容", () => {
    const info = describeApproval("mystery_tool", '{"apiKey":"sk-fake-123","path":"a.txt"}', base);
    expect(info.targetPath).toBe(resolve(base, "a.txt"));
    expect(info.impact).toBe("将通过该工具操作你的电脑，请确认参数符合预期");
    expect(info.impact).not.toContain("sk-fake-123");
  });

  it("绝对路径原样保留；非字符串 path 不算路径", () => {
    const absolute = resolve(base, "a.txt");
    expect(describeApproval("write_file", JSON.stringify({ path: absolute }), base).targetPath).toBe(absolute);
    expect(describeApproval("write_file", '{"path":123}', base).targetPath).toBeNull();
  });
});
