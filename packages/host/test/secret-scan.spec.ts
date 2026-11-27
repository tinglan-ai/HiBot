import { describe, expect, it } from "vitest";
import { describeSecretHit, scanSecrets, scanText } from "../src/secret-scan.js";

/**
 * 密钥判据的正反例。
 *
 * 这份规则被诊断包与记忆共用（两处各写一套迟早出现「诊断包能拦、记忆不拦」），
 * 所以两条底线都在这里钉住：**真密钥要认得出**，**普通文字不误报**——
 * 误报的代价是用户永远导不出诊断包、Bot 连「我用 Windows」都记不下。
 */

const ENCODER = new TextEncoder();

/** 刚好压线的假 key：sk- 之后 20 个字符，少一个就该不命中 */
const SK_KEY = `sk-${"testkey0123456789abc"}`;

function entry(name: string, text: string) {
  return { name, data: ENCODER.encode(text) };
}

describe("scanText（纯文本判据，记忆用它）", () => {
  it("认得出 sk- 开头的 key，报规则名与行号", () => {
    const hit = scanText(`我的 key 是 ${SK_KEY}`);
    expect(hit?.rule).toContain("sk-");
    expect(hit?.line).toBe(1);
  });

  it("命中的行号按 1 起算：第二行命中就是 2", () => {
    expect(scanText(`第一行没事\n第二行 ${SK_KEY}\n第三行`)?.line).toBe(2);
  });

  it("认得出 Bearer 认证头与 api_key 赋值（键名大小写都算）", () => {
    expect(scanText("Authorization: Bearer abcdef0123456789abcdef")?.rule).toContain("Bearer");
    expect(scanText('{"api_key": "abcdef0123456789"}')?.rule).toContain("api_key");
    expect(scanText("apiKey=abcdef0123456789")?.rule).toContain("api_key");
  });

  it("普通文字不误报：文档里的前缀、risk-based 这类词、太短的串都不算", () => {
    for (const text of [
      "我用 Windows",
      '{"msg":"risk-based 规则命中，sk- 只是文档里的前缀"}',
      "sk-abc",
      "Bearer 短",
      '{"api_key": "***"}',
    ]) {
      expect(scanText(text)).toBeNull();
    }
  });
});

describe("scanSecrets（打包遍历，诊断包用它）", () => {
  it("多份 entry 时只报第一条命中，带上文件名", () => {
    const hit = scanSecrets([entry("README.txt", "没有密钥"), entry("logs/main.log", `第一行\n${SK_KEY}`)]);
    expect(hit?.file).toBe("logs/main.log");
    expect(hit?.line).toBe(2);
  });

  it("干净的一包返回 null", () => {
    expect(scanSecrets([entry("README.txt", "这只是说明"), entry("meta.json", "{}")])).toBeNull();
  });

  it("命中内容一个字都不进返回值：报错信息不能自己变成泄漏渠道", () => {
    const hit = scanSecrets([entry("logs/main.log", SK_KEY)]);
    if (hit === null) throw new Error("应当命中");
    expect(JSON.stringify(hit)).not.toContain(SK_KEY);
    expect(describeSecretHit(hit)).not.toContain(SK_KEY);
    // 但得说清在哪儿：不然开发者找不到该修的地方
    expect(describeSecretHit(hit)).toContain("logs/main.log");
    expect(describeSecretHit(hit)).toContain("第 1 行");
  });
});
