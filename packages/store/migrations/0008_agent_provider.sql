-- 0008_agent_provider：每个 Bot 可以选自己的网关
-- 之前全局只有一份模型配置，用户有多把 Key（公司网关 / 个人网关）时只能来回改全局设置。
-- 存量 Bot 留 NULL = 继续用默认网关，升级后行为完全不变。
ALTER TABLE agents ADD COLUMN provider_id TEXT;
