import { commandHead } from "../task-state.js";

/**
 * 任务标题：把一条 shell 命令变成一句人话。
 *
 * 为什么要有这一层：命令原文（`node -e "console.log('bg');setTimeout(...)`）是给
 * 开发者核对用的证据，不是标题。界面上的标题位置只有一行，写命令等于让普通用户
 * 看一串噪音；而"把它翻译成人话"是有规则的、会被改坏的判断，所以抽成纯函数钉在单测里。
 *
 * 铁律：认不出来就交回原文（按码点截断）。
 * 编一个漂亮的错标题比诚实的长命令更糟——用户会以为它跑的是别的东西。
 */

/** 标题上限（码点数）。卡片头一行放得下 24 个字，再多会被 CSS 的省略号吃掉 */
const MAX_TITLE_CHARS = 24;

/** 动作与对象之间的分隔：读起来是"运行脚本 · a.py"，不是"运行脚本a.py" */
const SEP = " · ";

/**
 * 关键词 → 人话标题。
 *
 * 为什么"扫所有词、第一个命中就定"而不是"只看第一个词"：
 * 动作经常不在第一个词上——`npm run build`、`npx playwright test`、
 * `pnpm --filter x test` 都是这样。而按出现顺序取第一个，恰好和"这条命令先干什么"一致：
 * `npm install vitest` 同时含 install 与 vitest，先装包，所以是「装依赖」。
 */
const ACTION_TITLES: ReadonlyMap<string, string> = new Map<string, string>([
  // 装依赖：install / ci / add / i 都是"把包弄到本地"这一件事
  ["install", "装依赖"],
  ["ci", "装依赖"],
  ["add", "装依赖"],
  ["i", "装依赖"],
  // 跑测试：几个跑测试的入口程序
  ["test", "跑测试"],
  ["tests", "跑测试"],
  ["vitest", "跑测试"],
  ["jest", "跑测试"],
  ["mocha", "跑测试"],
  ["pytest", "跑测试"],
  ["e2e", "跑测试"],
  // 构建：会产出东西的那一类
  ["build", "构建"],
  ["compile", "构建"],
  ["bundle", "构建"],
  ["webpack", "构建"],
  ["rollup", "构建"],
  ["esbuild", "构建"],
  ["make", "构建"],
  ["package", "构建"],
  /*
   * tsc 归「构建」而不是「编译」：
   * - 「编译」是程序员黑话。界面上再开一个同义词档位，用户要重新学一遍，
   *   而他们真正在意的只有一件事——"这命令是不是在把源码变成能跑的东西"；
   * - 对用户来说 tsc 和 vite/webpack 是同一类动作，分两个词说反而让人以为结果不同；
   * - 参数语义我们不看：`tsc --noEmit` 不出产物，但它仍是同一个入口程序。
   *   按参数猜"这次到底有没有产物"会猜错，猜错比不猜更糟。
   */
  ["tsc", "构建"],
]);

/**
 * 删除：第一个词就够定性，后面跟什么路径都不改变"这是在删东西"。
 *
 * POSIX 的 rm/rmdir/unlink 与 Windows 的 del/erase/Remove-Item 两套都认：
 * 同一台机器上 Git Bash、PowerShell、cmd 混着用是常态，只认一套会漏掉真实任务。
 */
const DELETE_COMMANDS: ReadonlySet<string> = new Set<string>([
  "rm",
  "rmdir",
  "unlink",
  "rd",
  "del",
  "erase",
  "remove-item",
]);

/**
 * 下载：curl/wget 几乎只用来把东西取下来；Invoke-WebRequest（别名 iwr）是 PowerShell
 * 里同一个动作。它们的参数（-O、-Uri、--output）不改变这件事的性质。
 */
const DOWNLOAD_COMMANDS: ReadonlySet<string> = new Set<string>([
  "curl",
  "wget",
  "iwr",
  "invoke-webrequest",
  "aria2c",
]);

/**
 * 只看不改的 git 子命令。
 *
 * 只认 status / log：这两条是"看一眼仓库现在什么样"，说成「查看 git 状态」是准确的。
 * commit / push / rebase 会改东西或必须带参数，笼统说成「git 操作」等于什么都没说，
 * 不如交回原文截断——诚实比顺口重要。
 */
const GIT_READ: ReadonlySet<string> = new Set<string>(["status", "log"]);

/**
 * 解释器：它们的第一个非选项参数通常是脚本文件。
 *
 * 标题里带上文件名才有用：「运行脚本 · a.py」比「运行脚本」多给了一条
 * "到底跑的是哪个"的线索，而这条线索正是用户回头核对时会问的。
 */
const INTERPRETERS: ReadonlySet<string> = new Set<string>([
  "node",
  "tsx",
  "ts-node",
  "deno",
  "bun",
  "python",
  "python3",
  "py",
  "ruby",
  "php",
  "bash",
  "sh",
  "zsh",
  "pwsh",
  "powershell",
]);

/**
 * "像脚本文件"的词：必须带扩展名，且只由路径字符组成。
 *
 * 严格到只认路径字符，是因为 `node -e "..."` 的内联代码会被空格切成碎片
 * （`console.log('bg');setTimeout(()`、`60000)/*xxx*\/` 之类），碎片里也有点号；
 * 放宽一点就会把代码碎片当成文件名塞进标题，那比不给文件名更难看。
 */
const SCRIPT_FILE = /^[\p{L}\p{N}@._:/\-\\]+\.[\p{L}\p{N}]+$/u;

/**
 * 只是"转发给下一个程序"的前缀词。
 *
 * `corepack pnpm --filter @hibot/desktop test` 和 `npx playwright test` 的动作在第二个词，
 * 不剥掉就只能落回原文——而这正是本模块要修的那件事。
 */
const WRAPPERS: ReadonlySet<string> = new Set<string>(["corepack", "npx", "pnpx", "bunx", "sudo"]);

/**
 * 把一条命令变成人话标题（≤ 24 个显示字符）。认不出来时**原样返回截断后的命令**，绝不编造。
 *
 * 截断保留前 24 个码点再接一个省略号：省略号不占这 24 个名额，
 * 否则正好 24 字的命令会被砍成 23 字加一个省略号，白丢一个字。
 */
export function taskTitle(command: string): string {
  /*
   * 多行脚本只按首行定性：标题回答的是"这条任务一开始在干什么"，
   * 第二行往后的内容在预览块和详情里一个字都不少地留着。
   */
  const head = commandHead(command);
  if (head === "") return "";
  return truncate(namedTitle(head) ?? head);
}

/** 认得出的命令 → 人话标题；认不出就是 null，由调用方回落到原文 */
function namedTitle(head: string): string | null {
  const words = stripWrappers(tokenize(head));
  const first = words[0];
  if (first === undefined) return null;
  const verb = first.toLowerCase();

  if (DELETE_COMMANDS.has(verb)) return "删除";
  if (DOWNLOAD_COMMANDS.has(verb)) return "下载";

  if (verb === "git") {
    const sub = words[1]?.toLowerCase();
    return sub !== undefined && GIT_READ.has(sub) ? "查看 git 状态" : null;
  }

  /*
   * 关键词扫描。跳过选项词（-p、--filter 之类），但它们的"值"不特殊处理：
   * 值一般不会撞上关键词表，而真要撞上（`--filter test` 这种）说明这条命令
   * 本来就围着 test 转，说「跑测试」也不算错。
   * 脚本名带后缀的（`test:unit`、`build:web`）只看冒号前那截：
   * 那是同一类动作的具体分档，标题里分那么细没用。
   */
  for (const word of words) {
    if (word.startsWith("-")) continue;
    const [root] = word.toLowerCase().split(":");
    const title = ACTION_TITLES.get(root ?? "");
    if (title !== undefined) return title;
  }

  if (INTERPRETERS.has(verb)) return runScriptTitle(words.slice(1));
  return null;
}

/**
 * 「运行脚本 · 文件名」。
 *
 * 三种情况分得很清楚：
 * - 有脚本文件 → 带上文件名；
 * - 有非选项参数但没有文件名（`node -e "..."` 的内联代码）→ 只说「运行脚本」，
 *   不把代码碎片塞进标题；
 * - 只有选项（`node -v`、`python --version`）→ 不给标题。那不是"跑脚本"，
 *   交回原文反而准确。
 */
function runScriptTitle(rest: readonly string[]): string | null {
  const file = rest.find((word) => !word.startsWith("-") && SCRIPT_FILE.test(word));
  if (file !== undefined) return `运行脚本${SEP}${basename(file)}`;
  return rest.every((word) => word.startsWith("-")) ? null : "运行脚本";
}

/** 文件名：路径部分不带。`src/a.js` 和 `a.js` 对用户是同一个信息，中间那截只会挤掉名字 */
function basename(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

/** 按空白切词，并去掉首尾引号：`npm run "build:web"` 里的引号不是词的一部分 */
function tokenize(head: string): string[] {
  return head
    .split(/\s+/)
    .filter((word) => word !== "")
    .map((word) => word.replace(/^["']+/, "").replace(/["']+$/, ""));
}

/** 剥掉前缀转发词，直到真正的动作词露出来 */
function stripWrappers(words: readonly string[]): string[] {
  let start = 0;
  while (start < words.length && WRAPPERS.has((words[start] ?? "").toLowerCase())) start += 1;
  return words.slice(start);
}

/**
 * 按码点截断。
 *
 * 不能用 slice：JS 的 slice 按 UTF-16 单元切，一串 emoji 会被切成半个代理对，
 * 渲染出来是一个方块乱码。`[...str]` 按码点切，一个 emoji 是一个元素，切不出半个。
 */
function truncate(text: string): string {
  const chars = [...text];
  if (chars.length <= MAX_TITLE_CHARS) return text;
  return `${chars.slice(0, MAX_TITLE_CHARS).join("")}…`;
}
