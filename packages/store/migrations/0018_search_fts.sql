-- 0018_search_fts：会话搜索的全文索引（M3「可靠」——20 万条会话内搜索会撞 300ms 的隐患）
--
-- 现状：搜索是 content LIKE '%q%'，前缀通配走不了索引，只能全表扫；10 万条实测
-- 67–157ms，线性外推 20 万条上下就是 300ms 预算线。加 B-tree 索引救不了 %...%。
--
-- 为什么这里只建**普通表 + 触发器**，虚表交给 store 代码建（store/src/search.ts）：
--   1. CREATE VIRTUAL TABLE ... USING fts5 在没有编进 FTS5 的构建上会直接报错，
--      而迁移失败等于应用起不来。这里的目标是"没有 FTS5 也能开局，只是搜索退回 LIKE"。
--   2. unicode61 把一整串汉字当成一个 token（"牛肉汉堡"是一个词），
--      搜"汉堡"命中不了；要任意子串可搜，索引侧必须存"牛 肉 汉 堡"这种拆开的单字，
--      拆字只能在 JS 里做（SQL 逐字符拆是 O(n²) 的递归 CTE，流式写几百个 delta 会烧 CPU）。
--
-- 于是正文改动先登记进一个只存 rowid 的小队列，由 store 在搜索前刷进虚表：
-- 触发器保证**任何**写入都被登记（导入、老代码、直接 SQL 全都在内），
-- 刷索引的人再按 rowid 读回正文——不会出现"这条消息漏索引了"的静默错。

CREATE TABLE IF NOT EXISTS message_search_queue (
  -- 只存 message_parts.rowid，不复制正文：流式写几百次 delta 也只占一行
  part_rowid INTEGER PRIMARY KEY
);

-- 新增正文片段、正文变化：登记待刷新的 rowid
CREATE TRIGGER IF NOT EXISTS trg_message_search_ai
AFTER INSERT ON message_parts
WHEN new.kind = 'text'
BEGIN
  INSERT INTO message_search_queue (part_rowid) VALUES (new.rowid)
  ON CONFLICT (part_rowid) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS trg_message_search_au
AFTER UPDATE OF content ON message_parts
WHEN new.kind = 'text' OR old.kind = 'text'
BEGIN
  INSERT INTO message_search_queue (part_rowid) VALUES (new.rowid)
  ON CONFLICT (part_rowid) DO NOTHING;
END;

-- 删除也登记一次：刷索引时在 message_parts 里查不到这行，就从虚表里删掉。
-- 让删除走同一条路，是为了让触发器永远不碰虚表——虚表不存在（没有 FTS5）时
-- 删消息依然能正常工作。
CREATE TRIGGER IF NOT EXISTS trg_message_search_ad
AFTER DELETE ON message_parts
WHEN old.kind = 'text'
BEGIN
  INSERT INTO message_search_queue (part_rowid) VALUES (old.rowid)
  ON CONFLICT (part_rowid) DO NOTHING;
END;

-- 存量正文先全部登记：升级后第一次搜索会一次性刷进索引，不必等用户再改一遍。
-- 空正文不必登记：拆字后什么都索引不到。
INSERT OR IGNORE INTO message_search_queue (part_rowid)
SELECT rowid FROM message_parts WHERE kind = 'text' AND content <> '';
