-- 0023_default_avatar：默认 Bot 用矢量预设头像
--
-- 默认 Bot 之前是 🤖 emoji：22–64px 下是全彩贴纸，和全站的线稿图标/品牌色不是一套。
-- 只改"还是默认 emoji、没有自定义头像"的默认 Bot；用户自己选过 emoji 或上传过图片的不动。
UPDATE agents
SET avatar = 'preset:geom-circle'
WHERE id = 'default'
  AND avatar IS NULL
  AND emoji = '🤖';
