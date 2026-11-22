# ADR-0004 放弃 ORM 与 better-sqlite3，使用 Node 内置 `node:sqlite`

> 状态：已接受 ｜ 日期：2026-11-15 ｜ 决策者：Tech Lead

## 背景

HiBot 需要一个本地数据库存：Agent 配置、会话、消息、任务、审批、用量、审计。
单机、单写者、表数量 < 30、查询以"按会话取最近 N 条"为主。

候选：Prisma / Drizzle / TypeORM / better-sqlite3 / `node:sqlite` / 纯 JSON 文件 / LevelDB。

## 事实（已在本机实测）

- 本机 Node **24.22.1**，`require('node:sqlite')` 的 `DatabaseSync` 可直接建表、插入、查询，**通过**。
- Electron 45 自带 Node（`engines.node >= 22.12.0`），`node:sqlite` 自 Node 22.5 起可用。
- `node:sqlite` 是**内置模块**：不需要 `electron-rebuild`，不需要 MSVC/VS Build Tools，不需要 prebuild 二进制。
- `better-sqlite3` 是原生模块：Electron 每次大版本升级都要 rebuild；Windows 上要装 VS Build Tools；
  打包时要 `asarUnpack`；CI 上要为每个平台预编译。这是社区里最常见的"Electron 打包翻车点"之一。

## 决策

**使用 `node:sqlite`（`DatabaseSync`），不引入任何 ORM。**

配套约束：

1. 只在主进程/宿主进程打开数据库，渲染器永不直连。
2. `PRAGMA journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`。
3. 所有写操作进一个 `WriteQueue`（串行），读操作可并发。
4. 迁移用 `migrations/NNNN_*.sql` + `PRAGMA user_version`，启动时在事务里执行，失败回滚并阻止启动。
5. 仓储层手写：每个聚合一个 `XxxRepository`，方法返回领域对象，SQL 直接写。
6. 复杂查询用视图或手写 SQL；**不引入查询构建器**。

## 后果

**好的**

- 打包零原生依赖 → "下载即用"的承诺成立，也是 M1 验收的前提（ADR-0001 的验证方式）。
- 升级 Electron 不用 rebuild，长期维护成本显著降低。
- SQL 直写，慢查询一眼看得出来，没有 ORM 生成的意外 JOIN。

**坏的**

- 没有类型安全的查询 DSL，字段名写错只能靠测试发现 → 用表驱动测试 + 编译期常量表名缓解。
- `node:sqlite` 比 `better-sqlite3` 略慢（API 相似但成熟度低）；我们的负载（单用户、消息量级 10 万）无影响。
- `node:sqlite` 在 Node 22/24 之间 API 有轻微变动，需要锁 Node 大版本。

**需要跟进**

- 若将来做"400 人共享宿主"，SQLite 的单写者会成瓶颈 → 那时换 PostgreSQL，**仓储接口不变**，
  这也是不用 ORM 的另一个好处：换实现只改仓储层。

## 验证方式

- `pnpm build && pnpm package:win` 后，在**未安装 VS Build Tools** 的干净 Windows 机器上安装并启动成功。
- 压测：10 万条消息的会话，`SELECT ... ORDER BY id DESC LIMIT 50` < 5ms。
