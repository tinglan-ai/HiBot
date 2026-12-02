import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentSummary,
  PermissionSettings,
  PersonaVersion,
  ProviderList,
} from "@hibot/protocol";
import {
  BOT_EMOJIS,
  BOT_TIER_OPTIONS,
  type BotFormValues,
  type BotTier,
  DEFAULT_BOT_TIER,
  personaSummary,
  validateBotForm,
} from "../../../lib/agents.js";
import { type HibotClient } from "../../../lib/client.js";
import { formatLastActive } from "../../../lib/time.js";
import { errorText } from "../../../lib/error.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";
import { ErrorState } from "../../../components/feedback.js";
import { AvatarPicker } from "../avatar/avatar-picker.js";
import { PRESET_PERSONAS, type BotPreset } from "../presets.js";
import { ModelNameField } from "../../settings/components/model-name-field.js";
import { PersonaEditor } from "./persona-editor.js";
import { PresetStrip } from "./preset-strip.js";

/**
 * Bot 表单弹层的目标：新建，或者编辑某一个 Bot。
 *
 * 用带 mode 的对象而不是"agent | null"：新建和编辑共用一套字段，
 * 但提交的接口和标题不同，混成一个可空 Agent 会让每处调用点自己猜现在是什么模式。
 */
export type BotFormTarget = { mode: "create" } | { mode: "edit"; agent: AgentSummary };

/** 点模板之前草稿里是什么。只这三项会被模板改掉，撤销也就只还原这三项 */
type PresetSnapshot = { name: string; persona: string; avatar: string | null };

/**
 * 档位强弱直接按 BOT_TIER_OPTIONS 的顺序（只读 → 工作区 → 完全）。
 *
 * 不另写一张 rank 表：那张表一旦和按钮列表的顺序不一致，"高于上限"的判断就会指错人，
 * 而这种错只在用户选了最严/最宽那档时才露出来。
 */
function tierRank(tier: BotTier): number {
  return BOT_TIER_OPTIONS.findIndex((option) => option.value === tier);
}

/** 档位中文名从同一份选项里取，不在文案里手写"工作区"三个字——改名时两处不能只改一处。 */
function tierLabel(tier: BotTier): string {
  return BOT_TIER_OPTIONS.find((option) => option.value === tier)?.label ?? tier;
}

/**
 * 新建 / 编辑 Bot。
 *
 * 只做"名字 + 头像 + 档位 + 人格"这几件事：头像里的预设与上传裁剪都在 AvatarPicker 内完成。
 * 新建和编辑共用同一套字段与校验，差别只在标题、按钮文案和提交的接口——
 * 拆成两个弹层的话，字段迟早长歪。
 * 遮罩 + 面板 + Esc + 点遮罩关这套照搬设置面板——两个弹层长得像两个产品，用户要多想一遍。
 */
export function BotFormModal({
  client,
  target,
  onClose,
  onSaved,
  onAgentUpdated,
}: {
  client: HibotClient;
  target: BotFormTarget;
  onClose: () => void;
  /** 保存成功后把最新 Bot 交给主界面：新建的追加并选中、编辑的替换列表项，弹层自己不再管列表 */
  onSaved: (agent: AgentSummary) => void;
  /**
   * 宿主那边的 Bot 变了、但弹层还要继续开着（人格回滚）：同步给主界面。
   * 不同步的话，用户关掉再打开会看到回滚前的人格，一按保存就把它写回去了。
   */
  onAgentUpdated: (agent: AgentSummary) => void;
}): React.JSX.Element {
  const editing = target.mode === "edit" ? target.agent : null;
  /**
   * 弹层里最新的 updatedAt。不能一直读 editing.updatedAt：回滚成功后主界面换的是列表项，
   * target.agent 仍是打开时的快照，下一次保存会拿旧时间戳去撞乐观并发校验。
   */
  const [agentUpdatedAt, setAgentUpdatedAt] = useState(editing?.updatedAt ?? 0);
  /** 打开时的值。判断"有没有没保存的修改"要和它比，不能复用 dirty——改头像/档位不会置位 */
  const initialForm = useMemo<BotFormValues>(
    () =>
      editing === null
        ? { name: "", emoji: BOT_EMOJIS[0], persona: "", tier: DEFAULT_BOT_TIER }
        : { name: editing.name, emoji: editing.emoji, persona: editing.persona, tier: editing.tier },
    [editing],
  );
  const [form, setForm] = useState<BotFormValues>(initialForm);
  /**
   * 新建时默认给一个矢量预设，而不是把 🤖 emoji 放大到 64px 当贴纸。
   * 用户仍可在头像区换成 emoji / 上传图；这里只决定"第一眼"。
   */
  const initialAvatar = editing?.avatar ?? (editing === null ? "preset:clay-violet" : null);
  // 头像单独存：它不走 BotFormValues 的文本校验，但同样要参与 dirty 比较
  const [avatar, setAvatar] = useState<string | null>(initialAvatar);
  // 一打开就满屏红字太凶：动过手才显示校验
  const [dirty, setDirty] = useState(false);
  /**
   * 刚点过模板的那句提示，和"填之前是什么"。
   *
   * undo 为 null = 点之前名字和人格都是空的：没有可还原的内容，就别摆一个点了没反应的按钮。
   */
  const [presetNote, setPresetNote] = useState<{ text: string; undo: PresetSnapshot | null } | null>(null);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  const [busy, setBusy] = useState(false);
  // 关弹层前要确认的两种"会丢东西"：放弃草稿、被恢复覆盖
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<PersonaVersion | null>(null);
  // null = 还没拉到。空数组是"确实一版都没有"，两者不能混：拉到之前说"没有历史"是在说假话
  const [versions, setVersions] = useState<PersonaVersion[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  // 网关列表：null = 还没拉到。空列表 = 一个网关都没配，两者不能混
  const [providers, setProviders] = useState<ProviderList | null>(null);
  const [providersLoading, setProvidersLoading] = useState(true);
  /**
   * 没读到网关清单的原因。
   *
   * 以前这里是静默吞掉：网关选择器干脆不出现，模型清单按钮也灰着（提示"先选择网关"），
   * 用户会以为"我没配网关"，而其实只是这次没读到——重试一下就有。
   */
  const [providersError, setProvidersError] = useState<string | null>(null);
  // 这个 Bot 用哪个网关；null = 跟随默认网关。不进 BotFormValues：那是"名字/头像/人格/档位"的校验域
  const [providerId, setProviderId] = useState<string | null>(editing?.providerId ?? null);
  // 覆盖网关的模型名；空 = 用网关自己的默认模型
  const [modelOverride, setModelOverride] = useState(editing?.model ?? "");
  /**
   * 宿主的档位上限（全局档位）。null = 还没拉到或拉不到。
   *
   * 拉不到就不显示这一行：猜一个上限比不说更糟——用户会照着猜的那个值改档，
   * 然后发现还是不生效。
   */
  const [permission, setPermission] = useState<PermissionSettings | null>(null);
  const isDirty =
    form.name !== initialForm.name ||
    form.emoji !== initialForm.emoji ||
    avatar !== initialAvatar ||
    form.persona !== initialForm.persona ||
    form.tier !== initialForm.tier ||
    providerId !== (editing?.providerId ?? null) ||
    modelOverride.trim() !== (editing?.model ?? "");

  /**
   * 点一个模板：名字、人格、头像一起进草稿，但不提交——点错了还能改，关掉也不会凭空多一只 Bot。
   *
   * 已经有内容时照样覆盖，并把旧值记下来给「撤销」。三种做法里只有这个不让人丢字：
   * "只在空着时才填"在用户敲了半个名字时就成了点了没反应；"先问一句"在最顺手的一步上刹一脚。
   */
  function applyPreset(preset: BotPreset): void {
    const previous: PresetSnapshot = { name: form.name, persona: form.persona, avatar };
    const hadText = previous.name.trim() !== "" || previous.persona.trim() !== "";
    setForm((f) => ({ ...f, name: preset.name, persona: preset.persona }));
    setAvatar(`preset:${preset.avatar}`);
    setDirty(true);
    setPresetNote({ text: "已填入模板，可以直接改。", undo: hadText ? previous : null });
  }

  /** 撤销 = 把点模板之前那三项还回去。没记到旧值（本来就是空的）就什么都不做 */
  function undoPreset(): void {
    if (presetNote === null || presetNote.undo === null) return;
    const previous = presetNote.undo;
    setForm((f) => ({ ...f, name: previous.name, persona: previous.persona }));
    setAvatar(previous.avatar);
    setPresetNote({ text: "已还原点模板前的名字和人格。", undo: null });
  }

  /**
   * 用户自己动手了就收回模板那条提示。
   *
   * 它是"刚填进去"的通知，不是常驻状态；更要紧的是：留着「撤销」，
   * 用户点下去会连他填完模板后敲的字一起回滚，那才是真的丢字。
   */
  function touched(): void {
    setDirty(true);
    setPresetNote(null);
  }

  /**
   * 关弹层前的闸门。
   *
   * 4000 字的人格改到一半按 Esc 或点遮罩就全没了；保存请求还在飞时关掉，
   * 失败提示会落在一个已卸载的弹层上，用户会以为保存成功。
   */
  const requestClose = useCallback(() => {
    if (busy) return;
    setPendingRestore(null);
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [busy, isDirty, onClose]);

  const dialogRef = useDialogFocus<HTMLFormElement>(requestClose);

  const check = validateBotForm(form);
  const errors = check.ok ? {} : check.errors;

  const loadVersions = useCallback(async () => {
    if (editing === null) return;
    try {
      setVersions(await client.listPersonaVersions(editing.id));
      setVersionsError(null);
    } catch (error) {
      setVersionsError(errorText(error));
    }
  }, [client, editing]);

  // 打开就拉一次：面板一出现历史就得是对的，而不是等用户去点一下才知道有没有
  useEffect(() => {
    void loadVersions();
  }, [loadVersions]);

  /*
   * 打开就拉一次档位上限。
   *
   * 生效档位取「全局」与「Bot」中更严的那个（宿主 effectiveTier），所以 Bot 侧选了「完全」
   * 也可能一行都不生效。以前界面不说这件事，等于让用户以为档位是自己的开关——
   * 每次打开都重拉，是因为宿主重启后全局档位可能已经变了。
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const settings = await client.getPermissionSettings();
        if (!cancelled) setPermission(settings);
      } catch {
        // 拉不到只是少一句提示：档位照常能选能存，不打断用户
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  /**
   * 网关列表同样打开就拉：选网关是"这个同事用谁付钱"，不该先点开设置再回来。
   *
   * 失败不再静默：拉不到就把原因和重试摆出来，并且说清"仍然可以手填模型名"——
   * 少了这一句，用户面对一个灰按钮只会以为这个应用不让他填。
   */
  const loadProviders = useCallback(async (): Promise<void> => {
    setProvidersLoading(true);
    setProvidersError(null);
    try {
      setProviders(await client.listProviders());
    } catch (error) {
      setProvidersError(errorText(error));
    } finally {
      setProvidersLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  async function save(): Promise<void> {
    // 再校验一次拿载荷：按钮的 disabled 只是提示，不该是唯一防线
    const result = validateBotForm(form);
    if (!result.ok) {
      setDirty(true);
      return;
    }
    setBusy(true);
    try {
      // 编辑时人格清空也要发出去：PATCH 省略字段等于"不改"，用户删掉的那段就删不掉了
      // 网关与模型总是显式发：漏掉 providerId 等于"不改"，用户把它切回默认就切不回去了
      const placement = {
        providerId,
        model: modelOverride.trim() === "" ? null : modelOverride.trim(),
      };
      const saved =
        editing === null
          ? await client.createAgent({
              ...result.payload,
              avatar,
              providerId,
              // 新建接口里 model 只能是字符串或省略："留空"就是省略，不是传 null
              ...(modelOverride.trim() === "" ? {} : { model: modelOverride.trim() }),
            })
          : await client.updateAgent(editing.id, {
              ...result.payload,
              // 头像在 picker 里已经上传成 upload:<id> 或 preset:<id>，这里只负责写引用
              avatar,
              persona: result.payload.persona ?? "",
              ...placement,
              // 用打开时（或上次回滚后）看到的版本做 CAS，期间别处改过就 409
              expectedUpdatedAt: agentUpdatedAt,
            });
      if (editing !== null) setAgentUpdatedAt(saved.updatedAt);
      onSaved(saved);
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /**
   * 回滚到某一版人格。
   *
   * 宿主那边当场生效，所以表单要立刻变成那一版——否则用户接着点保存，会把旧人格又写回去。
   * 回滚本身不新增版本，但列表里那条「当前」标记要跟着挪，重拉一次最省心。
   */
  async function restore(version: PersonaVersion): Promise<void> {
    if (editing === null) return;
    // 恢复会当场覆盖草稿：先确认。每行一个的按钮，误点概率比"保存"还高
    if (isDirty) {
      setPendingRestore(version);
      return;
    }
    await applyRestore(version);
  }

  /** 真正落库的恢复。确认条点「恢复并覆盖」时直接走这里 */
  async function applyRestore(version: PersonaVersion): Promise<void> {
    if (editing === null) return;
    setRestoringId(version.id);
    try {
      const updated = await client.rollbackPersona(editing.id, version.id, agentUpdatedAt);
      setForm((f) => ({ ...f, persona: updated.persona }));
      // 回滚也会推进 updatedAt：记下来，紧接着的保存才不会拿着旧值撞 409
      setAgentUpdatedAt(updated.updatedAt);
      onAgentUpdated(updated);
      setStatus({ text: "已恢复这一版人格", tone: "ok" });
      await loadVersions();
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setRestoringId(null);
    }
  }

  /*
   * 选中的档高于宿主上限 = 保存了也不会生效。
   *
   * 不禁用按钮：用户仍要能表达"我想要完全档"这个意图（也便于以后全局档位放开后直接生效），
   * 但代价必须当场说清楚——这行字就是"不撒谎"这件事实体化的地方。
   */
  const ceiling = permission?.ceiling ?? null;
  const overCeiling = ceiling !== null && tierRank(form.tier) > tierRank(ceiling);

  // 历史时间走左栏同一套口径：用户刚在左栏见过「3 分钟前」，这里换成「14:03」他得换算一遍
  const now = Date.now();
  const submitLabel = editing === null ? "创建" : "保存";
  // 没单独选网关 = 跟随默认网关：模型清单要问默认网关要，否则按钮永远灰着
  const modelProviderId = providerId ?? providers?.defaultProviderId ?? null;
  /**
   * 模型清单按钮灰着的原因。
   *
   * 三种完全不同的处境不该共用一句"先选择网关"：只有"没读到"点重试就能好，
   * "一个都没配"则要用户去设置里加——说错了，用户就会去点一个帮不上忙的地方。
   */
  const gatewayHint =
    providersError !== null
      ? "没读到网关，先在上面点重试"
      : providersLoading
        ? "正在读取网关…"
        : "还没有网关：可以先手填模型名，网关到「设置」里加";

  return (
    <div className="settings" data-testid="bot-backdrop" onClick={requestClose}>
      <form
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--wide dialog-shell"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-title"
        data-testid="bot-form"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="dialog-shell__head">
          <h2 className="settings__title" id="bot-title">
            {editing === null ? "新建 Bot" : "Bot 设置"}
          </h2>
          <p className="settings__intro">
            {editing === null
              ? "给它一个名字和一句人格。人格会拼进系统提示，决定它怎么说话、负责什么。"
              : "改名、换头像、调档位，改完点保存。人格历史里能找回之前的设定。"}
          </p>
        </div>
        <div className="dialog-shell__body">

        {/*
          只有新建时给「从模板开始」：编辑时换人设等于把这位同事的经验清零，
          那里留「人格模板」那一排（只换人格）就够了。
        */}
        {editing === null ? (
          <PresetStrip
            onPick={applyPreset}
            status={
              presetNote === null ? null : (
                <div className="preset-strip__status">
                  {/* role=status 只包这句话：「撤销」是按钮，塞进活区里读屏会把它当成一条通知念一半 */}
                  <p className="preset-strip__note" role="status" data-testid="bot-preset-note">
                    {presetNote.text}
                  </p>
                  {presetNote.undo === null ? null : (
                    <button
                      type="button"
                      className="preset-strip__undo"
                      onClick={undoPreset}
                      data-testid="bot-preset-undo"
                    >
                      撤销
                    </button>
                  )}
                </div>
              )
            }
          />
        ) : null}

        <section className="bot-form__section" aria-labelledby="bot-section-identity">
          <header className="bot-form__section-head">
            <h3 className="bot-form__section-title" id="bot-section-identity">身份</h3>
            <span className="bot-form__section-hint">名字和头像</span>
          </header>
          <label className="settings__field">
            <span className="settings__label">名字</span>
            <input
              className="settings__input"
              autoFocus
              maxLength={40}
              spellCheck={false}
              autoComplete="off"
              placeholder="例如 小助、文案张、老周"
              value={form.name}
              onChange={(event) => {
                touched();
                setForm((f) => ({ ...f, name: event.target.value }));
              }}
              data-testid="bot-name"
            />
            {dirty && errors.name ? <span className="settings__error">{errors.name}</span> : null}
          </label>

          <div className="settings__field">
            <span className="settings__label">头像</span>
            <AvatarPicker
              client={client}
              avatar={avatar}
              emoji={form.emoji}
              onAvatarChange={(next) => {
                touched();
                setAvatar(next);
              }}
              onEmojiChange={(emoji) => {
                touched();
                setForm((f) => ({ ...f, emoji }));
              }}
            />
          </div>
        </section>

        <section className="bot-form__section" aria-labelledby="bot-section-persona">
          <header className="bot-form__section-head">
            <h3 className="bot-form__section-title" id="bot-section-persona">人格</h3>
            <span className="bot-form__section-hint">说话方式与职责</span>
          </header>
          <div className="settings__field">
            {/* 人格已经不是单个 textarea 了（两个视图），label 用 span + 分组语义，不再 htmlFor */}
            <span className="settings__label">人格</span>
            {/*
              新建时的模板入口是上面那条「从模板开始」（名字 + 人格 + 头像一起填），
              这里只留给编辑：改一位已有同事的说话方式时，不该连它的名字一起换掉。
            */}
            {editing === null ? null : (
              <div className="bot-templates">
                {PRESET_PERSONAS.map((t) => (
                  <button
                    key={t.label}
                    type="button"
                    className="btn btn--ghost btn--sm"
                    // 模板只是起点：填进去之后还能接着改，所以直接覆盖 textarea 的值
                    onClick={() => setForm((f) => ({ ...f, persona: t.text }))}
                    data-testid="bot-template"
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            )}
            <PersonaEditor
              value={form.persona}
              baseline={initialForm.persona}
              onChange={(next) => {
                touched();
                setForm((f) => ({ ...f, persona: next }));
              }}
              // 说话式只出草稿：改写结果回到 form.persona，用户点保存才真正落库
              onRewrite={(instruction) => client.rewritePersona({ instruction, persona: form.persona })}
            />
            {dirty && errors.persona ? <span className="settings__error">{errors.persona}</span> : null}
          </div>

          {/*
            人格历史只在编辑时给：新建时还没保存过一版，摆一个空列表只会让人以为功能坏了。
            默认收起：版本是"想回滚时才看"的东西，展开占三行会把人格输入框顶出首屏。
          */}
          {editing === null ? null : (
            <details className="settings__field persona-history-box" data-testid="persona-history">
              <summary className="settings__label">人格历史（最近 20 版）</summary>
              {versionsError === null ? null : (
                <div className="settings__status settings__status--bad" role="alert">
                  {versionsError}
                </div>
              )}
              {versions === null ? (
                <p className="panel__empty">正在读取历史…</p>
              ) : versions.length === 0 ? (
                <p className="panel__empty">还没有可回滚的版本。改一次人格并保存，这里就会出现旧的那一版。</p>
              ) : (
                <ul className="persona-history">
                  {versions.map((version) => {
                    // 与表单里的人格一致就算"现在用的这一版"：回滚后表单会变成那一版，标记跟着挪
                    const current = version.persona === form.persona;
                    return (
                      <li className="persona-version" data-testid="persona-version" key={version.id}>
                        <span className="persona-version__time">{formatLastActive(version.createdAt, now)}</span>
                        <span className="persona-version__text">{personaSummary(version.persona)}</span>
                        {current ? <span className="persona-version__current">当前</span> : null}
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={() => void restore(version)}
                          disabled={restoringId !== null}
                          data-testid="persona-restore"
                        >
                          {restoringId === version.id ? "恢复中…" : "恢复"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </details>
          )}
        </section>

        <section className="bot-form__section" aria-labelledby="bot-section-model">
          <header className="bot-form__section-head">
            <h3 className="bot-form__section-title" id="bot-section-model">模型</h3>
            <span className="bot-form__section-hint">用哪个网关回答</span>
          </header>
          {/*
            网关：多网关之后"这个同事用谁的钱"是它身份的一部分，和档位一样该在这儿选。
            四态：没读到（说清 + 重试）/ 正在读 / 一个都没配（不摆下拉，选了也是假的）/ 有内容。
            没有网关时不摆一个只有"跟随默认网关"的下拉：那会让用户以为已经选好了。
          */}
          {providersError !== null ? (
            <div className="settings__field">
              <span className="settings__label">网关</span>
              <ErrorState
                title="没能读到网关"
                detail={providersError}
                onRetry={() => void loadProviders()}
                retrying={providersLoading}
                testId="bot-providers-error"
                retryTestId="bot-providers-retry"
              />
              <span className="settings__hint">不耽误新建：模型名可以手填，网关回头在「设置」里补。</span>
            </div>
          ) : providers === null ? (
            <p className="settings__hint" data-testid="bot-providers-loading">
              正在读取网关…
            </p>
          ) : providers.providers.length === 0 ? null : (
            <label className="settings__field">
              <span className="settings__label">网关</span>
              <select
                className="settings__input"
                value={providerId ?? ""}
                onChange={(event) => {
                  setDirty(true);
                  setProviderId(event.target.value === "" ? null : event.target.value);
                }}
                data-testid="bot-provider"
              >
                <option value="">跟随默认网关</option>
                {providers.providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {`${provider.name}（${provider.model}）${provider.isDefault ? " · 默认" : ""}`}
                  </option>
                ))}
              </select>
              <span className="settings__hint">
                换网关就是换"谁付钱、谁算"。一个网关不够用时，到「模型设置」里再加一个。
              </span>
            </label>
          )}

          <ModelNameField
            client={client}
            providerId={modelProviderId}
            label="模型名（可留空）"
            placeholder="留空 = 用网关默认的那个；填了就只用这个模型"
            value={modelOverride}
            onChange={(next) => {
              setDirty(true);
              setModelOverride(next);
            }}
            disabled={busy}
            maxLength={200}
            testId="bot-model"
            disabledHint={gatewayHint}
            showCapability
          />
        </section>

        <section className="bot-form__section" aria-labelledby="bot-section-tier">
          <header className="bot-form__section-head">
            <h3 className="bot-form__section-title" id="bot-section-tier">档位</h3>
            <span className="bot-form__section-hint">它能动什么</span>
          </header>
          <div className="settings__field">
            <span className="settings__label" id="bot-tier-label">
              权限档位
            </span>
            {/* 三选一而不是下拉：这一格是授权决定，三个选项摆开才看得见代价 */}
            <div className="bot-tier" role="group" aria-labelledby="bot-tier-label" data-testid="bot-tier">
              {BOT_TIER_OPTIONS.map((option) => {
                const active = form.tier === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={`bot-tier__option${active ? " bot-tier__option--active" : ""}`}
                    aria-pressed={active}
                    onClick={() => setForm((f) => ({ ...f, tier: option.value }))}
                    data-testid={`bot-tier-${option.value}`}
                  >
                    <span className="bot-tier__label">{option.label}</span>
                    <span className="bot-tier__hint">{option.hint}</span>
                  </button>
                );
              })}
            </div>
            {ceiling === null ? null : (
              <>
                {/* 上限写在选项正下方：用户刚读完三档的代价，正好接上"再多也没用"这一句 */}
                <p className="bot-tier__ceiling" data-testid="bot-tier-ceiling">
                  当前上限：{tierLabel(ceiling)}（由宿主的全局档位决定，可在 设置 → 权限 里调整）
                </p>
                {/* 警示那一句用 .note--danger：与权限区同一套方块几何，全站只有一种形状 */}
                {overCeiling ? (
                  <p className="note note--danger" role="status" data-testid="bot-tier-cap">
                    选它不会生效：宿主上限是「{tierLabel(ceiling)}」。要真的放开，得先改宿主的全局档位。
                  </p>
                ) : null}
              </>
            )}
          </div>
        </section>

        <div
          className={`settings__status settings__status--${status === null ? "idle" : status.tone}`}
          data-testid="bot-status"
          role="status"
        >
          {status?.text ?? ""}
        </div>

        {confirmDiscard || pendingRestore !== null ? (
          <div className="bot-confirm" role="alert" data-testid="bot-confirm-discard">
            <span>
              {pendingRestore === null
                ? "还有没保存的修改，关掉就没了。"
                : "恢复这一版会覆盖你当前没保存的修改。"}
            </span>
            <span className="bot-confirm__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => {
                  setConfirmDiscard(false);
                  setPendingRestore(null);
                }}
                data-testid="bot-confirm-cancel"
              >
                继续编辑
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => {
                  const version = pendingRestore;
                  setConfirmDiscard(false);
                  setPendingRestore(null);
                  if (version === null) onClose();
                  else void applyRestore(version);
                }}
                data-testid="bot-confirm-ok"
              >
                {pendingRestore === null ? "放弃修改" : "恢复并覆盖"}
              </button>
            </span>
          </div>
        ) : null}

        </div>
        <div className="dialog-shell__foot">
          <div className="settings__actions">
            <button
              type="button"
              className="btn btn--ghost"
              onClick={requestClose}
              disabled={busy}
              data-testid="bot-cancel"
            >
              取消
            </button>
            <button type="submit" className="btn" disabled={!check.ok || busy} data-testid="bot-save">
              {busy ? `${submitLabel}中…` : submitLabel}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
