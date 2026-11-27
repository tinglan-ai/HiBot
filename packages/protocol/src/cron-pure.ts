/**
 * 5 段标准 cron 的解析与"下一次触发时刻"计算（纯函数，不 import 任何东西）。
 *
 * 为什么手写而不引 cron 依赖：这里要的只有"分 时 日 月 周"五段和一点集合运算。
 * 现成的 cron 库往往带秒级语法、时区数据库、任务队列——那些在这里全是风险面
 * （多一种语法，就多一种用户写错规则的写法），而不是功能。
 *
 * 为什么放在 protocol 的 /pure 子路径：同一份实现必须被两处用上——宿主算"什么时候真跑"，
 * 设置面板算"下次运行：明天 09:00"的实时预览。分成两份实现，迟早出现
 * "界面显示的时间和真正跑的时间不是同一个时刻"，而那恰好是用户判断自己写对没有的唯一依据。
 */

/** 一条 cron 解析出来的取值集合。所有数组都升序、去重。 */
export interface CronSpec {
  /** 0-59 */
  minutes: number[];
  /** 0-23 */
  hours: number[];
  /** 1-31 */
  daysOfMonth: number[];
  /** 1-12 */
  months: number[];
  /** 0-6，0 = 周日（解析时把 7 归一到 0） */
  daysOfWeek: number[];
  /**
   * 日与周这两段是否被"限定"过。
   *
   * 不能拿"集合是不是满的"当场判断：判断日时用满集的 31 会漏掉 2 月（2 月没有 31 号），
   * 于是 `0 9 1-31 * *` 会在二月整月不跑。这里在解析时算一次，后面判定只看标志。
   */
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
}

/** 星期几个字。0 = 周日，与 Date.getDay() 一致 */
const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"] as const;

/** 一位数补零：09:05 不是 9:5 */
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 解析一段里的一个数字。位数与范围都卡死：cron 里没有小数、没有负数、没有 1e3 */
function fieldNumber(text: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/u.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

/**
 * 解析一段（例如 `1,3,5`、`9-18`、`8`、或"星号加步长"）。
 *
 * 支持星号、数字、`a-b` 范围、以及步长（星号或范围后面跟斜杠 n），也可以逗号组合。
 * 写法上 `a/n`（单值带步长）被拒：它的语义在几种 cron 实现里各不相同，
 * 与其猜用户的意思，不如让他重写一个不会误解的。
 */
function parseField(text: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    if (part === "") return null;

    const slash = part.indexOf("/");
    const body = slash === -1 ? part : part.slice(0, slash);
    let step = 1;
    if (slash !== -1) {
      const stepText = part.slice(slash + 1);
      if (!/^\d{1,2}$/u.test(stepText)) return null;
      step = Number(stepText);
      if (step < 1) return null;
    }

    let low: number;
    let high: number;
    if (body === "*") {
      low = min;
      high = max;
    } else {
      const dash = body.indexOf("-");
      if (dash === -1) {
        const single = fieldNumber(body, min, max);
        // 单值带步长（a/n）的语义有歧义，拒绝
        if (single === null || slash !== -1) return null;
        low = single;
        high = single;
      } else {
        const from = fieldNumber(body.slice(0, dash), min, max);
        const to = fieldNumber(body.slice(dash + 1), min, max);
        // 反过来写（5-1）在各个实现里含义不一，一律当看不懂
        if (from === null || to === null || from > to) return null;
        low = from;
        high = to;
      }
    }

    for (let value = low; value <= high; value += step) values.add(value);
  }
  return [...values].toSorted((a, b) => a - b);
}

/**
 * 解析 5 段 cron。看不懂就返回 null，调用方（协议校验、调度器）据此给用户一句人话。
 *
 * 严格 5 段：不认 6 段（秒）、不认 @daily 这类别名、不认 `?`。
 * 少一种写法，就少一种"看起来能用但其实不跑"的规则。
 */
export function parseCron(expr: string): CronSpec | null {
  const fields = expr.trim().split(/\s+/u);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, domField, monthField, dowField] = fields;
  if (
    minuteField === undefined ||
    hourField === undefined ||
    domField === undefined ||
    monthField === undefined ||
    dowField === undefined
  ) {
    return null;
  }

  const minutes = parseField(minuteField, 0, 59);
  const hours = parseField(hourField, 0, 23);
  const daysOfMonth = parseField(domField, 1, 31);
  const months = parseField(monthField, 1, 12);
  const rawDaysOfWeek = parseField(dowField, 0, 7);
  if (
    minutes === null ||
    hours === null ||
    daysOfMonth === null ||
    months === null ||
    rawDaysOfWeek === null
  ) {
    return null;
  }

  // 0 与 7 都是周日：库里只留 0，判定与文案都只认一个值
  const daysOfWeek = [...new Set(rawDaysOfWeek.map((day) => (day === 7 ? 0 : day)))].toSorted((a, b) => a - b);

  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    // 满集就算"没限定"：`*`、`*/1`、`1-31` 在语义上都是每天
    dayOfMonthRestricted: daysOfMonth.length !== 31,
    dayOfWeekRestricted: daysOfWeek.length !== 7,
  };
}

/**
 * 这一天是否匹配"日 / 周"两段。
 *
 * 两段都被限定时取**并集**（任一条成立就跑）：这是 cron 沿用几十年的约定，
 * `0 9 1 * 1` 意思是"每月 1 号**和**每周一早上 9 点"。用交集会静默少跑一半，
 * 而这正是"用户以为设了却没动静"的经典来源。
 */
function dayMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.dayOfMonthRestricted && !spec.dayOfWeekRestricted) return true;
  const domMatch = spec.daysOfMonth.includes(date.getDate());
  const dowMatch = spec.daysOfWeek.includes(date.getDay());
  if (spec.dayOfMonthRestricted && spec.dayOfWeekRestricted) return domMatch || dowMatch;
  return spec.dayOfMonthRestricted ? domMatch : dowMatch;
}

/**
 * 严格晚于 from 的下一个触发时刻；算不出来返回 null（4 年内一次都不会触发的规则）。
 *
 * 按**本机时区**算：用户说"每天 9 点"指的是他墙上时钟的 9 点，不是 UTC 的。
 * 也刻意没有时区参数——本版本不支持选时区（PRD 明确不做），多一个能传时区却没人传的参数，
 * 只会让下一个人以为"选时区"这件事已经做了。
 *
 * 按字段跳跃而不是逐分钟推进：逐分钟要扫到 4 年后才能确认"这条规则永远不会触发"
 * （约 210 万次 Date 运算），而按字段跳一天/一小时/一分钟，最坏情况也只有十几万次。
 */
export function nextRunAfter(spec: CronSpec, from: Date): Date | null {
  const minutes = new Set(spec.minutes);
  const hours = new Set(spec.hours);
  const months = new Set(spec.months);

  const cursor = new Date(from.getTime());
  // 严格晚于 from：先归到整分，再前进一分钟
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  // 4 年足够覆盖"闰年 2 月 29 日"（下一个必然在 4 年内）。
  // ponytail: 2100 年不是闰年，那一年 2 月 29 日的规则会提前判成 null；等真到 2100 年再说。
  const limit = new Date(from.getTime());
  limit.setFullYear(limit.getFullYear() + 4);
  const limitMs = limit.getTime();

  while (cursor.getTime() <= limitMs) {
    if (!months.has(cursor.getMonth() + 1)) {
      // 这个月整月不跑：跳到下个月 1 日零点（必须先归日再改月，否则 1/31 +1 月会溢出到 3 月）
      cursor.setDate(1);
      cursor.setHours(0, 0, 0, 0);
      cursor.setMonth(cursor.getMonth() + 1);
      continue;
    }
    if (!dayMatches(spec, cursor)) {
      cursor.setHours(0, 0, 0, 0);
      cursor.setDate(cursor.getDate() + 1);
      continue;
    }
    if (!hours.has(cursor.getHours())) {
      cursor.setMinutes(0, 0, 0);
      cursor.setHours(cursor.getHours() + 1);
      continue;
    }
    if (!minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(cursor.getTime());
  }
  return null;
}

/**
 * 错过多久就不再补跑。
 *
 * 2 小时是"应用关了、机器睡了"与"人就去开了个会"之间的分界：超过 2 小时的那一次
 * 补跑通常已经没意义（09:00 的早报在 15:00 突然冒出来），而用户真正想要的是
 * "下一次照常"——所以宁可记一条"跳过"，也不假装它按时跑过。
 */
export const RULE_MISS_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/**
 * 这一趟是不是"错过太久"。
 *
 * 参数是 Date 而不是 ms：调用方手里本来就是 Date（nextRunAfter 的产物），
 * 让它在两处各 .getTime() 一次，只是多两次可能写错的口子。
 */
export function isMissedTooLong(
  nextRunAt: Date,
  now: Date,
  thresholdMs: number = RULE_MISS_THRESHOLD_MS,
): boolean {
  return now.getTime() - nextRunAt.getTime() > thresholdMs;
}

/** 常见写法的中文说法：`0 9 * * *` → 「每天 09:00」 */
export function describeCron(expr: string): string {
  const spec = parseCron(expr);
  // 看不懂就原样还回去：界面上显示用户自己写的那串，比显示"无效表达式"更能帮他找到错在哪
  if (spec === null) return expr.trim();

  const singleMinute = spec.minutes.length === 1 ? spec.minutes[0] : undefined;
  const singleHour = spec.hours.length === 1 ? spec.hours[0] : undefined;
  const timeText =
    singleHour !== undefined && singleMinute !== undefined
      ? `${pad2(singleHour)}:${pad2(singleMinute)}`
      : null;

  if (timeText !== null) {
    if (!spec.dayOfMonthRestricted && !spec.dayOfWeekRestricted) return `每天 ${timeText}`;
    if (spec.dayOfMonthRestricted && !spec.dayOfWeekRestricted) {
      return `每月 ${spec.daysOfMonth.join("、")} 号 ${timeText}`;
    }
    if (!spec.dayOfMonthRestricted && spec.dayOfWeekRestricted) {
      const days = spec.daysOfWeek.map((day) => WEEKDAY_NAMES[day] ?? String(day)).join("、");
      return `每周${days} ${timeText}`;
    }
  }

  // 多分钟（`*/15` 这类）且其余都是"每天"：说成"每小时的第几分"
  if (!spec.dayOfMonthRestricted && !spec.dayOfWeekRestricted && singleHour === undefined) {
    const minutes = spec.minutes.map((minute) => pad2(minute)).join("、");
    return `每小时的第 ${minutes} 分钟`;
  }

  return expr.trim();
}
