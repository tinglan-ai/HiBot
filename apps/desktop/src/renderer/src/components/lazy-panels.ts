import { lazy } from "react";

/**
 * 非首屏面板的懒加载清单。
 *
 * 首屏只该有左栏、消息流、输入框与顶栏；设置、审批中心、任务中心、对话面板、
 * Bot 表单这些"点开才用"的东西各自成 chunk，不进首屏那一次解析。
 *
 * 单独放在一个文件里而不是散在 App.tsx：App 已经一千多行，而这份清单
 * 是"哪些算非首屏"的唯一答案，单元测试也直接对着它验懒加载边界。
 *
 * 每个面板只有一份动态 import：React.lazy 与点击时的预取共用它。
 * 分成两份写法的话浏览器会为同一个模块发两次请求，用户点完还要多等一次往返。
 */
const loadSettings = async () =>
  (await import("../features/settings/components/settings-panel.js")).SettingsPanel;
const loadApprovals = async () =>
  (await import("../features/approvals/components/approvals-panel.js")).ApprovalsPanel;
const loadTasks = async () => (await import("../features/tasks/components/tasks-panel.js")).TasksPanel;
const loadArchived = async () =>
  (await import("../features/bots/components/archived-panel.js")).ArchivedPanel;
const loadSessions = async () =>
  (await import("../features/sessions/components/sessions-panel.js")).SessionsPanel;
const loadGroupCreate = async () =>
  (await import("../features/sessions/components/group-create-modal.js")).GroupCreateModal;
const loadKeymap = async () => (await import("./keymap-overlay.js")).KeymapOverlay;
const loadBotForm = async () => (await import("../features/bots/components/bot-form-modal.js")).BotFormModal;

/**
 * 具名导出包成 default 形态是 React.lazy 的要求（它只认 default）。
 *
 * 人格编辑器与头像裁剪器不单独 lazy：它们只被 Bot 表单用到，
 * 跟着那一个 chunk 走就够了，多切一层只是多一次请求。
 */
export const LazySettingsPanel = lazy(async () => ({ default: await loadSettings() }));
export const LazyApprovalsPanel = lazy(async () => ({ default: await loadApprovals() }));
export const LazyTasksPanel = lazy(async () => ({ default: await loadTasks() }));
export const LazyArchivedPanel = lazy(async () => ({ default: await loadArchived() }));
export const LazySessionsPanel = lazy(async () => ({ default: await loadSessions() }));
export const LazyGroupCreateModal = lazy(async () => ({ default: await loadGroupCreate() }));
export const LazyKeymapOverlay = lazy(async () => ({ default: await loadKeymap() }));
export const LazyBotFormModal = lazy(async () => ({ default: await loadBotForm() }));

/**
 * 面板 → 预取函数。
 *
 * 点击的同一刻调它：与上面 React.lazy 内部那次 import 是同一个模块请求，
 * 浏览器只会取一次。提前发是为了不等 React 的渲染调度，不是替代 Suspense 占位。
 */
export const PANEL_PRELOAD = {
  settings: loadSettings,
  approvals: loadApprovals,
  tasks: loadTasks,
  archived: loadArchived,
  sessions: loadSessions,
  group: loadGroupCreate,
  keymap: loadKeymap,
  botForm: loadBotForm,
} as const;

export type PanelKey = keyof typeof PANEL_PRELOAD;
