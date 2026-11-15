-- 0010_agent_avatar：Bot 头像
-- 之前头像就是一个 emoji。现在用户可以选内置 SVG 或上传图片，引用存在这一列；
-- 存量 Bot 留 NULL = 继续用 emoji，升级后看到的样子完全不变。
ALTER TABLE agents ADD COLUMN avatar TEXT;
