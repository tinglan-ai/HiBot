/**
 * 会话摘要的读取规则（渲染器侧）。
 *
 * 单独一个 .ts 而不是塞进组件文件：这条规则要在 Node 下单独验（见同目录的 .spec.ts），
 * 而组件那边带着 .css 导入，进单测就得把样式也一起解析一遍。
 */

/**
 * 摘要正文，没有就是 null。
 *
 * 参数收成 unknown、再在这里做一次运行时收窄，而不是声明成 { summary?: string | null }：
 * 这个字段**还没进 protocol 的 SessionSummary**（那是主线接线的热点文件），而 TS 的
 * "弱类型"规则会因为两边没有公共属性直接报错——那样就只剩 `as` 一条路。选收窄还有第二个
 * 好处：导入的旧数据、手改过的库都可能让这一列不是字符串，收窄本来就要做，不是为了绕过检查。
 *
 * 宿主侧现在就会把这一个字段带过来（app.ts 的 toSessionDto 直接展开 SessionRow），
 * protocol 补上 `summary?: string | null` 之后，这里一行都不用改。
 *
 * 空串按"没有"处理：库里不该出现空摘要（store 的 setSummary 把空串当清空），但别的
 * 写入方可能塞进来一段空白，那时画一行空白小字比不画更难看。
 */
export function sessionSummaryText(session: unknown): string | null {
  if (typeof session !== "object" || session === null) return null;
  const raw = (session as { summary?: unknown }).summary;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}
