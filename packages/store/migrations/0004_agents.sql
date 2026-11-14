-- 0004_agents：Bot（Agent）表
-- 一个 Bot = 一个有人格、有模型、有权限档位的身份。会话挂在它下面。

CREATE TABLE agents (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  -- 头像先就是一个 emoji：SVG 头像集与上传裁剪是 M2 的事（HIB-050a/b）
  emoji      TEXT NOT NULL DEFAULT '🤖',
  -- 人格描述，拼进系统提示。空字符串表示"按默认的来"
  persona    TEXT NOT NULL DEFAULT '',
  -- 覆盖全局模型名；NULL = 用设置里那个
  model      TEXT,
  tier       TEXT NOT NULL DEFAULT 'workspace' CHECK (tier IN ('readonly','workspace','full')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- 重名很烦人（"哪个助理？"），但删掉之后名字要能复用，所以唯一索引带 WHERE
CREATE UNIQUE INDEX ux_agents_name ON agents (name) WHERE deleted_at IS NULL;
CREATE INDEX ix_agents_alive ON agents (created_at) WHERE deleted_at IS NULL;

-- 老库里已有的会话 agent_id 都是 'default'。不补这一行的话，
-- 升级后 Bot 列表是空的，用户的会话却还在——比丢了还难受。
INSERT INTO agents (id, name, emoji, persona, model, tier, created_at, updated_at)
SELECT 'default', 'HiBot', '🤖', '', NULL, 'workspace', 0, 0
WHERE NOT EXISTS (SELECT 1 FROM agents WHERE id = 'default');
