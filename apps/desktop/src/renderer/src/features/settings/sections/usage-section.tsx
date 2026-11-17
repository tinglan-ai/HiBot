import type { HibotClient } from "../../../lib/client.js";

/**
 * 「用量」区（本轮新增的接缝）。
 *
 * 用户现在能看到"这个月花了多少 token"的唯一方式是去供应商后台翻账单。
 * 这一段给"本机自己记的量与花费"留位置：真实内容由用量这一支在同一个文件里补齐，
 * 设置面板不用改。
 *
 * client 先留着不用的原因：这一块的数据全部来自宿主（/v1/usage），
 * 签名先定死，省得实现时再改一次调用方。
 */
export function UsageSection({ client: _client }: { client: HibotClient }): React.JSX.Element {
  return (
    <section className="system" aria-labelledby="usage-title" data-testid="settings-usage">
      <h3 className="system__title" id="usage-title">
        用量
      </h3>
      <p className="settings__hint">正在准备用量统计…</p>
    </section>
  );
}
