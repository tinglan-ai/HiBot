import { z } from "zod";
import { ALL_TOOLS } from "./all-tools.js";
import { REQUEST_TOOLS_NAME } from "./builtin-request.js";
import { tierRank, type PermissionTier, type ToolDefinition, type ToolGroup } from "./types.js";

/**
 * 按需投喂（《10-架构/04》§2.15）。
 *
 * 为什么不先让模型自己说"这轮要哪些工具"：多一次模型调用就多一次失败机会，
 * 而判断所需的输入（用户说的话、有没有活的后台任务、上一轮用过什么）本地本来就有。
 * 规则漏了工具时有兜底：模型可以调 request_tools 补要，代价是一次往返。
 */

/** 恒定投喂。这四个是入口：看目录、看文件、搜代码、申请别的工具；缺任何一个模型都会卡住。 */
const ALWAYS_ON: ReadonlySet<string> = new Set(["read_file", "list_dir", "search_files", "read_skill", REQUEST_TOOLS_NAME]);

/**
 * 写意图。中英文都收：用户说"改一下"和说 "edit this" 的概率一样高。
 *
 * 宁可多给：多三个工具只花几百 token；漏了写工具，用户得把需求重说一遍再等一轮。
 * 中文侧刻意不收单字"建"（会把"构建"误判成写），只收"新建/创建"这类完整词。
 */
const WRITE_INTENT =
  /写|改|编辑|修改|创建|新建|删|移除|移动|重命名|保存|修复|重构|替换|格式化|更新|插入|\b(?:write|edit|modify|create|delete|remove|move|rename|save|fix|refactor|replace|format|update|patch|insert)\b/iu;

/** 执行意图。跑测试、装依赖、看 git 状态、编译都算。 */
const EXEC_INTENT =
  /运行|执行|命令|测试|构建|编译|安装|启动|跑|脚本|终端|打包|部署|\b(?:run|exec|execute|command|test|tests|build|compile|install|start|script|shell|terminal|git|npm|pnpm|yarn|node|bash|powershell|curl|tsc|vitest|jest)\b/iu;

/**
 * 屏幕意图：用户让 Bot "看看屏幕上""点那个按钮"的时候。
 *
 * 中文侧刻意收完整的"点击 / 点一下 / 双击"，不收单字"点"——「三点开始」「重点看」
 * 都会误命中，而多给两个只读工具只花几百 token，误给一个"看起来能动鼠标"的印象
 * 代价更高。窗口类词（界面/窗口/弹窗）在技术对话里也常见，同样按"宁可多给"处理。
 */
const SCREEN_INTENT =
  /屏幕|桌面|界面|窗口|弹窗|按钮|输入框|下拉|页签|任务栏|点击|点一下|双击|右键|截图|前台|最小化|最大化|\b(?:screen|desktop|window|dialog|button|click|double-?click|right-?click|screenshot|foreground|taskbar)\b/iu;

/**
 * 记忆意图：用户说"记住""你还记得吗"的时候。
 *
 * 不收单字"记"（"记录一下文件大小"不该把它当成记忆请求）；而"记住 / 记忆 / 还记得 /
 * 忘掉 / 删掉那条"这几种说法在实际对话里几乎只出现在记忆语境。
 */
const MEMORY_INTENT =
  /记住|记为|记一下|记下来|记忆|还记得|你记得|忘掉|忘了那条|删掉那条|以后都|从现在起|\b(?:remember|memorize|recall|forget)\b/iu;

/**
 * 生图意图：用户说"画一张…""配个图""做个海报"的时候。
 *
 * 为什么不塞进常驻工具集：generate_image **每次调用都花钱**。常驻意味着模型在
 * 任何一轮都可能顺手画一张——用户只是问"这个按钮长什么样"，账上就多几毛钱。
 * 所以它只在这一轮的话里真的出现生图词时才投喂。
 *
 * 中文侧收的是只有生图才会出现的词（画、图片、海报、配图、生图、头像、壁纸、封面）；
 * 单字"画"会误命中"动画/漫画/笔画"，但那些语境下多给一个工具只花几百 token，
 * 而漏给一个"画个logo"代价是用户得把需求重说一遍。和写意图同一条取舍。
 */
const IMAGE_INTENT =
  /画|图片|图像|插画|海报|配个?图|生成图|生图|头像|壁纸|logo|封面|示意图|\b(?:draw|drawing|image|picture|photo|poster|illustration|logo)\b/iu;

/**
 * 联网意图：用户让 Bot "查一下""搜搜看""这个链接讲了什么"的时候。
 *
 * 收单字"查"是有意的：它与"检查/查看"共用词根，会多给两个联网工具——但这只多花几百
 * token，而漏给的时候用户得再补一句"你上网查一下"，还得等一整轮。和写意图同一条取舍。
 * "最新/今天/新闻/价格"这几个词则几乎只出现在"要现成资料"的语境里。
 */
const WEB_INTENT =
  /查|搜|搜一下|最新|近期|今天|实时|新闻|资料|调研|价格|行情|联网|上网|网上|网页|网址|链接|官网|博客|(?:search|google|bing|browse|web|website|url|link|latest|news|research|http)/iu;

/** request_tools 单次上限，和工具参数 schema 保持一致。 */
const MAX_REQUESTED_TOOLS = 20;

/**
 * 判断"申请的工具名存不存在"要知道全量工具名。
 * 取自 ALL_TOOLS 而不是 registry：registry 依赖本文件，反向 import 就成环了。
 */
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(ALL_TOOLS.map((tool) => tool.name));

export interface SelectInput {
  /** 用户这一轮说的话。只做关键词匹配，不解析语义 */
  text: string;
  /** 当前档位。minTier 高于它的工具不投喂：省 token，也避免注定被拒的调用 */
  tier: PermissionTier;
  /** 有没有还在跑的后台任务 */
  hasLiveJobs: boolean;
  /** 本会话最近用过的工具名 */
  recentTools: readonly string[];
  /** request_tools 申请到的工具名，从下一次请求生效 */
  requested?: readonly string[];
}

/**
 * 按确定性规则选出这一轮投喂的工具子集。纯函数：同样的输入永远得到同样的结果。
 *
 * 顺序只由 all 决定，不按命中顺序重排：模型侧的 prompt 缓存按工具表前缀命中，
 * 顺序一变整段缓存全失效，"省下的 token"又全花回去了。
 */
export function selectTools(input: SelectInput, all: readonly ToolDefinition[]): readonly ToolDefinition[] {
  const groups = new Set<ToolGroup>();

  if (WRITE_INTENT.test(input.text)) groups.add("write");
  if (EXEC_INTENT.test(input.text)) groups.add("exec");
  if (SCREEN_INTENT.test(input.text)) groups.add("screen");
  if (MEMORY_INTENT.test(input.text)) groups.add("memory");
  if (IMAGE_INTENT.test(input.text)) groups.add("image");
  if (WEB_INTENT.test(input.text)) groups.add("web");

  const byName = new Map<string, ToolDefinition>();
  for (const tool of all) byName.set(tool.name, tool);

  // 近期用过的工具把所属组整组留下：模型刚在改文件，下一句"继续"也还得能改
  let jobsInPlay = input.hasLiveJobs;
  for (const name of input.recentTools) {
    const tool = byName.get(name);
    if (tool === undefined) continue;
    for (const group of tool.groups) {
      groups.add(group);
      if (group === "jobs") jobsInPlay = true;
    }
  }

  // 有活在跑就得能看输出、能止损；而看输出的时候多半还要再起命令，所以执行类一起给
  if (jobsInPlay) {
    groups.add("jobs");
    groups.add("exec");
  }

  const requested = new Set(input.requested ?? []);
  const tier = tierRank(input.tier);

  return all.filter((tool) => {
    if (tierRank(tool.minTier) > tier) return false;
    return ALWAYS_ON.has(tool.name) || requested.has(tool.name) || tool.groups.some((group) => groups.has(group));
  });
}

/** request_tools 的参数形状。这里只取 tools，不做完整校验——执行前那次 schema 还会再校验一遍。 */
const RequestShape = z.object({ tools: z.array(z.unknown()).optional() });

/**
 * 解析 request_tools 的参数。
 *
 * 只认名字：reason 是给用户看"为什么申请"的，缺了不影响这一轮补投喂。
 * 参数写坏也不抛——回合不该因为模型把 JSON 写错就中断，空列表等于"没申请"，下一轮照常。
 */
export function parseToolRequest(rawArguments: string): { names: string[]; unknown: string[] } {
  const names: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();

  for (const entry of readRequestedEntries(rawArguments)) {
    if (names.length >= MAX_REQUESTED_TOOLS) break;
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (!KNOWN_TOOL_NAMES.has(name)) unknown.push(name);
  }
  return { names, unknown };
}

/** 外部输入（模型生成的参数）先落到 unknown，再按形状取；读不出来就当没申请。 */
function readRequestedEntries(rawArguments: string): readonly unknown[] {
  if (rawArguments.trim() === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(rawArguments);
  } catch {
    // 模型偶尔把参数写坏（少引号、被截断）。这里不当失败处理：当成没申请，回合继续
    return [];
  }
  const parsed = RequestShape.safeParse(value);
  return parsed.success ? (parsed.data.tools ?? []) : [];
}
