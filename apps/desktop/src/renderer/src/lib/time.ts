const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 本地零点。跨天要按日历日算：23:50 和次日 00:10 只差 20 分钟，却确实是"昨天"。 */
function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 超过一周就不说"几天前"了，直接给日期。同年省掉年份：左栏只有 220px，宽了名字就没地方。 */
function formatDate(at: number, now: number): string {
  const d = new Date(at);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  return d.getFullYear() === new Date(now).getFullYear()
    ? `${month}月${day}日`
    : `${d.getFullYear()}年${month}月${day}日`;
}

/**
 * 左栏里"最后活跃"的文案。
 *
 * now 必须显式传：这是个纯函数，测试要能把时间钉死；组件里用 Date.now() 传进来。
 */
export function formatLastActive(at: number | null, now: number): string {
  // 从没聊过给一句人话，留空会让左栏看起来缺了一块
  if (at === null) return "还没聊过";
  // 机器时钟回拨时 diff 会是负数，当成"刚刚"，别显示"−3 分钟前"
  const diff = Math.max(0, now - at);
  if (diff < MINUTE) return "刚刚";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;

  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY);
  if (days <= 1) return "昨天";
  if (days <= 7) return `${days} 天前`;
  return formatDate(at, now);
}

/**
 * 归档时间的文案。
 *
 * 复用上面那套"多久之前"的口径，而不是另写一套日期格式：用户刚在左栏见过「3 分钟前」，
 * 归档列表里再换成「14:03」就得让他在脑子里换算一遍。协议里这个字段是可选的，空值直说不知道。
 */
export function formatArchivedAt(at: number | null, now: number): string {
  if (at === null) return "归档时间未知";
  const relative = formatLastActive(at, now);
  return relative === "刚刚" ? "刚刚归档" : `${relative}归档`;
}

/**
 * 授权还剩多久。和上面那个反着算：一个说"过去多久"，一个说"还有多久"。
 *
 * 一律向下取整：剩 29.6 天说成"29 天"只是保守，说成"30 天"会让人晚一天发现权限过期。
 * 过期或时钟漂移到未来时直说"已过期"，不出现"-3 分钟"这种没人读得懂的文案。
 */
export function formatGrantExpiry(expiresAt: number, now: number): string {
  const left = expiresAt - now;
  if (left <= 0) return "已过期";
  if (left < MINUTE) return "还有不到 1 分钟";
  if (left < HOUR) return `还有 ${Math.floor(left / MINUTE)} 分钟`;
  if (left < DAY) return `还有 ${Math.floor(left / HOUR)} 小时`;
  return `还有 ${Math.floor(left / DAY)} 天`;
}
