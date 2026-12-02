import { useCallback, useEffect, useState } from "react";
import type { AgentSummary, SessionSummary } from "@hibot/protocol";
import { type HibotClient } from "../../lib/client.js";
import { errorText } from "../../lib/error.js";
import { keyLabel, validateModelForm } from "../../lib/settings.js";
import { validateBotForm } from "../../lib/agents.js";
import { AVATAR_PRESETS } from "../bots/avatar/presets.js";
import { PRESET_PERSONAS } from "../bots/presets.js";
import { BotAvatar } from "../bots/components/bot-avatar.js";
import { ModelNameField } from "../settings/components/model-name-field.js";
import { DelayedSkeleton, ErrorState } from "../../components/feedback.js";
import {
  DEFAULT_BOT_NAME,
  ONBOARDING_EXAMPLE,
  type OnboardingDraft,
  type OnboardingStep,
} from "./onboarding-state.js";

/**
 * 启动向导（HIB-053）：三步走完，用户手上就有一个能聊天的同事。
 *
 * 为什么要有它：首次启动没配模型时，旧首屏只有一句「先接上你自己的模型」，
 * 然后让用户自己去设置里翻。那不是引导，是把配置的锅甩给用户。
 *
 * 三条硬规则，每一条都对应一次"看起来成功了其实没有"：
 * 1. **测通才能下一步**：填了地址就放行，等于让用户带着一个必然失败的后端进主界面。
 * 2. **密钥不回显**：输入框 type=password，保存后立刻清空，界面只剩尾号；
 *    localStorage 里只有"已配置"这个事实（见 onboarding-state.ts 的白名单写入）。
 * 3. **跳过要说实话**：明确告诉用户"随时可以在设置里配"，不能装作已经配好了。
 *
 * 组件自己不落盘也不持有 agents 列表：进度由 App 持久化，Bot 列表在 App 里，
 * 两处各存一份迟早说岔（左栏说有一只、顶栏说没有）。
 */
export function OnboardingWizard({
  client,
  draft,
  bot,
  onChange,
  onSent,
  onFinish,
  onSkip,
  onBotUpdated,
}: {
  client: HibotClient;
  /** 当前进度（App 持有并持久化）。一份状态只有一个写入口 */
  draft: OnboardingDraft;
  /**
   * 要被"认识"的那位同事：宿主自带的默认 Bot。
   *
   * 向导不新建一只而是就地配置它，理由有三条，每条都是真问题：
   * 1. 语义——它就叫"你的第一位同事"，再建一只等于凭空多出一只没人认识的 Bot；
   * 2. 一致性——二次启动时主界面选中的是默认 Bot，新建的那只只在向导里出现过，
   *    用户点完示例句进主界面会看到一个空对话（消息发去了另一只的会话）；
   * 3. 重名——新建走 createAgent，用户填 HiBot 会直接 409。
   * null = 列表还没拉到（理论上不会：宿主 ensureDefault 保证它一直在）。
   */
  bot: AgentSummary | null;
  onChange: (next: OnboardingDraft) => void;
  /**
   * 第三步真的发出去了：把那个会话交给 App 载入，然后进主界面。
   *
   * 必须带上 sessionId：向导在第三步新建了一个会话，而主界面此刻还停在
   * 第二步选中 Bot 时建的那个「新对话」上。不切过去的话，用户点完示例句
   * 会被送回一个空的会话——消息发成功了，但他看不见，等于没发。
   */
  onSent: (agentId: string, session: SessionSummary) => void;
  /** 没走第三步就直接进主界面 */
  onFinish: () => void;
  /** 明确跳过：主界面照常进，但如实显示"还没配模型" */
  onSkip: () => void;
  /** 第二步配好的 Bot 交给 App 换掉列表里那一条 */
  onBotUpdated: (agent: AgentSummary) => void;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "bad" } | null>(null);
  // 密钥只活在这个组件的一次渲染里：保存成功立刻清空，连"再保存一次"的机会都不留
  const [apiKey, setApiKey] = useState("");
  const [tested, setTested] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  /**
   * 这只 Bot 最新的 updatedAt。
   *
   * 不能用 props.bot.updatedAt：保存成功后 App 换掉列表里那一条是异步的，
   * 用户从第三步退回第二步再改一次名字时，props 里可能还是打开时的快照——
   * 拿着旧时间戳去撞乐观并发校验，第二次保存必然 409。
   */
  const [botUpdatedAt, setBotUpdatedAt] = useState(bot?.updatedAt ?? 0);
  /**
   * 向导自己再读一次名单的兜底（第二步读不到同事时唯一的出路）。
   *
   * App 那份 agents 是主界面的列表，读失败时它是空数组，于是这里拿到的 bot 就是 null。
   * 以前那只表现为一句"稍等一下再试"，用户只能关掉向导从第一步重走。
   * 所以照群聊浮层（GroupCreateModal）的做法：要用的名单自己用 client 读一次，
   * 读失败就有地方说"没读到"并给重试。名单仍然只有 App 一份真相——这里只是借读。
   */
  const [reloadedBot, setReloadedBot] = useState<AgentSummary | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentsLoading, setAgentsLoading] = useState(false);
  /**
   * 已保存网关的 id：模型清单接口（GET /settings/providers/:id/models）只认宿主里
   * **已保存**的地址与密钥，所以"获取模型列表"必须等网关真的存下去之后才能亮。
   *
   * 为什么再问一次 listProviders：保存接口（PUT /settings/model）回的是 ModelSettings，
   * 里面没有 id——它是"默认网关"的老视图。真 id 只有列表里有，而向导保存的正是默认网关，
   * 取 defaultProviderId 就是刚存下去那一条；为此去改协议不值得（接口不归这条支线改）。
   */
  const [providerId, setProviderId] = useState<string | null>(null);
  const step = draft.step;

  // 名单优先用 App 那份（左栏与顶栏读的也是它），只有它读失败了才用向导自己读回来的这只
  const effectiveBot = bot ?? reloadedBot;

  /**
   * 读一次同事名单。
   *
   * 抽成 callback 是为了让"走进第二步时的自动再试"与「重试」按钮走同一条路径：
   * 两处各写一遍读法，迟早有一处忘了改（与群聊浮层的 loadMembers 同理）。
   */
  const loadBot = useCallback(async (): Promise<void> => {
    setAgentsLoading(true);
    setAgentsError(null);
    try {
      const list = await client.listAgents();
      // 选哪一只与 App 的口径一致：之前配过就是那只，否则第一只（宿主保证默认 Bot 一直在）
      const picked =
        draft.botId === null
          ? (list[0] ?? null)
          : (list.find((a) => a.id === draft.botId) ?? list[0] ?? null);
      if (picked === null) {
        // 读成功但一只都没有：重试仍然有意义（宿主可能正在启动），所以照样留给用户那一条路
        setAgentsError("宿主里现在还没有同事。点重试再看一次。");
        return;
      }
      setReloadedBot(picked);
      // 用刚读到的版本号做下一次保存的 CAS：留 0 会让每一次保存都撞 409
      setBotUpdatedAt(picked.updatedAt);
    } catch (error) {
      setAgentsError(errorText(error));
    } finally {
      setAgentsLoading(false);
    }
  }, [client, draft.botId]);

  // 走进第二步而名单还是空的，就自己读一次：等用户去点重试等于让他先撞一次墙
  useEffect(() => {
    if (step !== 2 || effectiveBot !== null) return;
    void loadBot();
  }, [step, effectiveBot, loadBot]);

  /*
   * 已配置才问 id：没保存过网关就还没有那条记录，问了也只能拿到 null。
   * 保存成功后 draft.modelConfigured 变成 true，这个 effect 立刻再跑一次——
   * 于是"保存完就能取列表"是真的，不依赖用户再走一步。
   */
  useEffect(() => {
    if (!draft.modelConfigured) {
      setProviderId(null);
      return;
    }
    let alive = true;
    void client
      .listProviders()
      .then((list) => {
        if (alive) setProviderId(list.defaultProviderId);
      })
      .catch(() => {
        // 拉不到 id 就保持灰着：清单只是填模型名时的辅助，不该把第一步弄成一片红
      });
    return () => {
      alive = false;
    };
  }, [client, draft.modelConfigured]);

  const patch = useCallback(
    (fields: Partial<OnboardingDraft>) => onChange({ ...draft, ...fields }),
    [draft, onChange],
  );

  const check = validateModelForm({ baseURL: draft.baseURL, model: draft.model, apiKey });
  // 已经配过（重启后回来）就不必再填密钥：宿主的 safeStorage 里那份还在
  const canTest = draft.modelConfigured || check.ok;

  /**
   * 第一步：保存网关并测试。
   *
   * 顺序是"先存后测"，与设置面板一致：测试接口测的是宿主里**已保存**的那份配置。
   * 反过来（先测再存）就得为未保存的配置造一条临时通道，宿主里会多一条
   * "密钥只在测试时出现过"的路径——不值得。
   */
  async function saveAndTest(): Promise<void> {
    setBusy(true);
    setStatus(null);
    setTested(false);
    try {
      if (!draft.modelConfigured) {
        const result = validateModelForm({ baseURL: draft.baseURL, model: draft.model, apiKey });
        if (!result.ok) {
          setStatus({
            text: result.errors.baseURL ?? result.errors.model ?? "再检查一下地址和模型名",
            tone: "bad",
          });
          return;
        }
        const saved = await client.saveModelSettings(result.payload);
        patch({
          baseURL: saved.baseURL,
          model: saved.model,
          modelConfigured: saved.configured,
          modelTail: saved.keyTail,
        });
        setApiKey("");
      }
      const testedResult = await client.testModel();
      // HIB-124：延迟是"网关慢"与"网关不通"的分界，和结论一起给
      const latency = testedResult.latencyMs === undefined ? "" : ` · 延迟 ${testedResult.latencyMs} ms`;
      setStatus({ text: `${testedResult.message}${latency}`, tone: testedResult.ok ? "ok" : "bad" });
      setTested(testedResult.ok);
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /**
   * 第二步：把名字/头像/人格写到那位默认同事身上。
   *
   * 写宿主而不是先存在 localStorage 里：第三步要真的发一句话，那句话得有作者。
   * 用 updateAgent 而不是 createAgent——见上面 bot 那段注释：向导配的是"第一位同事"，
   * 不是"再多一只"。这也顺带避开了重名 409（用户填 HiBot 是最常见的选择）。
   */
  async function saveBot(): Promise<void> {
    // 走到这里按钮本该是灰的（没读到同事就保存不出去）；留着是为了让键盘/程序触发时也有一句人话
    if (effectiveBot === null) {
      setStatus({ text: "还没读到你的同事：点上面那条提示里的「重试」再拉一次。", tone: "bad" });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const values = {
        name: draft.botName.trim() === "" ? DEFAULT_BOT_NAME : draft.botName,
        emoji: effectiveBot.emoji,
        persona: draft.persona,
        tier: effectiveBot.tier,
      };
      const result = validateBotForm(values);
      if (!result.ok) {
        setStatus({
          text: result.errors.name ?? result.errors.persona ?? "再检查一下名字和人格",
          tone: "bad",
        });
        return;
      }
      const updated = await client.updateAgent(effectiveBot.id, {
        name: result.payload.name,
        avatar: draft.avatar,
        // 人格清空也要发：PATCH 省略字段等于"不改"，用户删掉的那段就删不掉了
        persona: result.payload.persona ?? "",
        // 用本地记着的最新版本做 CAS：期间别处改过就 409，而不是无声覆盖
        expectedUpdatedAt: botUpdatedAt,
      });
      setBotUpdatedAt(updated.updatedAt);
      onBotUpdated(updated);
      patch({ step: 3, botId: updated.id, botName: updated.name, persona: updated.persona });
    } catch (error) {
      setStatus({ text: errorText(error), tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  /**
   * 第三步：把示例句真的发出去，然后进主界面。
   *
   * 走的是和主界面完全相同的两个接口（createSession + sendMessage），所以这一步验的是
   * "整条链路通"而不是"演示好看"：回复由 App 的 SSE 订阅渲染，用户一进主界面就在流式出现。
   * 不在向导里自己画一份回复——那是第二套消息渲染，迟早和主界面说不一样的话。
   */
  async function sendExample(): Promise<void> {
    if (effectiveBot === null) {
      setSendError("还没读到你的同事，先回上一步。");
      return;
    }
    setBusy(true);
    setSendError(null);
    try {
      const session = await client.createSession(effectiveBot.id, "第一次聊天");
      await client.sendMessage(session.id, ONBOARDING_EXAMPLE, crypto.randomUUID());
      // 先把这个会话交给 App 载入，再由它收起向导：回复要出现在用户眼前。
      // agentId 由这里给而不是让 App 猜：第二步中途关掉应用再打开时 draft.botId 还是 null，
      // 那时 App 猜不出来，会把用户送回一个空对话。
      onSent(effectiveBot.id, session);
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onboarding" data-testid="onboarding">
      <div className="onboarding__card">
        <header className="onboarding__head">
          <div className="onboarding__brand">HiBot</div>
          {/* 进度用文字 + 圆点：只给"1/3"读屏念不出还剩什么，只给圆点视觉用户看不出走到哪 */}
          <ol className="onboarding__steps" aria-label="向导进度">
            {STEPS.map((item) => {
              const state = item.step === step ? "current" : item.step < step ? "done" : "todo";
              return (
                <li
                  key={item.step}
                  className={`onboarding__step onboarding__step--${state}`}
                  aria-current={state === "current" ? "step" : undefined}
                  data-testid={`onboarding-step-${item.step}`}
                >
                  <span className="onboarding__step-dot" aria-hidden="true">
                    {state === "done" ? "✓" : item.step}
                  </span>
                  <span className="onboarding__step-label">{item.title}</span>
                </li>
              );
            })}
          </ol>
        </header>

        {step === 1 ? (
          <>
          <section className="onboarding__body" aria-labelledby="onboarding-title-1">
            <h1 className="onboarding__title" id="onboarding-title-1">
              接上你的模型
            </h1>
            <p className="onboarding__hint">
              用你自己的网关和 Key。密钥加密存在这台机器上，界面上只会显示尾号。
            </p>

            <div className="onboarding__form">
              <label className="settings__field">
                <span className="settings__label">网关地址</span>
                <input
                  className="settings__input"
                  autoFocus
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="https://your-gateway.example.com/v1"
                  value={draft.baseURL}
                  onChange={(event) => {
                    setTested(false);
                    patch({ baseURL: event.target.value });
                  }}
                  data-testid="onboarding-baseurl"
                />
                {check.ok || draft.baseURL.trim() === "" ? null : (
                  <span className="settings__error">{check.errors.baseURL}</span>
                )}
              </label>

              <ModelNameField
                client={client}
                // 保存过网关才有 id：清单接口只按宿主里**已保存**的那份地址与密钥去问
                providerId={providerId}
                label="模型名"
                placeholder="例如 deepseek-v3.2"
                value={draft.model}
                onChange={(next) => {
                  setTested(false);
                  patch({ model: next });
                }}
                disabled={busy}
                disabledHint="保存网关之后才能取列表：点「测试连接」会先保存再测"
                /*
                 * 灰着的按钮自己说不出原因，所以这里当面写清：保存之后就能取列表，
                 * 而模型名本来也可以手敲——不能让人以为"必须先有清单才能填"。
                 */
                hint={
                  providerId === null
                    ? "清单只是帮你选模型名：点「测试连接」会先保存网关，保存完这里就能取列表，模型名也可以直接敲。"
                    : undefined
                }
                testId="onboarding-model"
              />

              <label className="settings__field">
                <span className="settings__label">API Key</span>
                <input
                  className="settings__input"
                  // type=password：明文不回显。这是"密钥一步都不出宿主"在界面上的那一半
                  type="password"
                  spellCheck={false}
                  autoComplete="new-password"
                  placeholder={draft.modelConfigured ? "已保存，留空表示不修改" : "sk-…"}
                  value={apiKey}
                  onChange={(event) => {
                    setTested(false);
                    setApiKey(event.target.value);
                  }}
                  data-testid="onboarding-apikey"
                />
                {draft.modelConfigured ? (
                  <span className="settings__hint" data-testid="onboarding-key">
                    {keyLabel(draft.modelTail)}
                  </span>
                ) : null}
              </label>
            </div>

            {status === null ? null : (
              <div
                className={`settings__status settings__status--${status.tone}`}
                role={status.tone === "bad" ? "alert" : "status"}
                data-testid="onboarding-test-status"
              >
                {status.text}
              </div>
            )}
          </section>
          <div className="onboarding__foot">
            <div className="onboarding__actions">
              <button type="button" className="btn btn--ghost" onClick={onSkip} data-testid="onboarding-skip">
                跳过
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={!canTest || busy}
                onClick={() => void saveAndTest()}
                data-testid="onboarding-test"
              >
                {busy ? "正在测试…" : "测试连接"}
              </button>
              <button
                type="button"
                className="btn"
                // 测过才能下一步：没测通就放行，等于让用户带着一个必然失败的后端进主界面
                disabled={!tested || busy}
                onClick={() => {
                  patch({ step: 2 });
                  setStatus(null);
                }}
                data-testid="onboarding-next"
              >
                下一步
              </button>
            </div>
            <p className="onboarding__hint onboarding__hint--foot" data-testid="onboarding-test-hint">
              {tested
                ? "测通了。下一步去认识你的第一位同事。"
                : status?.tone === "bad"
                  ? "没测通：照上面那句提示改一下地址、模型名或密钥，再点一次测试。也可先「跳过」，稍后在设置里配。"
                  : canTest
                    ? "点「测试连接」验证通过后即可点「下一步」；也可先「跳过」，稍后在设置里配。"
                    : "填齐网关地址、模型名和 API Key 后点「测试连接」，测通即可点「下一步」；也可先「跳过」。"}
            </p>
          </div>
          </>
        ) : null}

        {step === 2 ? (
          <>
          <section className="onboarding__body" aria-labelledby="onboarding-title-2">
            <h1 className="onboarding__title" id="onboarding-title-2">
              认识你的第一位同事
            </h1>
            <p className="onboarding__hint">名字和人格随时能改。人格决定它怎么说话、负责什么。</p>

            {/*
              四态（M2）：名单"没读到"既不是"没有同事"，也不该只剩一句"稍等一下"。
              读失败时用户最需要的是"再拉一次"——关掉向导从第一步重走，代价大得离谱。
            */}
            {effectiveBot === null ? (
              agentsError === null ? (
                <DelayedSkeleton lines={2} label="正在读取你的同事" testId="onboarding-agents-loading" />
              ) : (
                <>
                  <ErrorState
                    title="没读到你的同事"
                    detail={agentsError}
                    onRetry={() => void loadBot()}
                    retrying={agentsLoading}
                    testId="onboarding-agents-load-error"
                    retryTestId="onboarding-agents-load-retry"
                  />
                  <span className="settings__hint" data-testid="onboarding-agents-load-hint">
                    名字和人格可以先填着：重试读到同事之后，「下一步」就能点了。
                  </span>
                </>
              )
            ) : null}

            <section className="onboarding__section" aria-labelledby="onboarding-identity-title">
              <header className="onboarding__section-head">
                <h2 className="onboarding__section-title" id="onboarding-identity-title">
                  身份
                </h2>
                <span className="onboarding__section-hint">名字和头像</span>
              </header>

              <label className="settings__field">
                <span className="settings__label">名字</span>
                <input
                  className="settings__input"
                  autoFocus
                  maxLength={40}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={DEFAULT_BOT_NAME}
                  value={draft.botName}
                  onChange={(event) => patch({ botName: event.target.value })}
                  data-testid="onboarding-bot-name"
                />
              </label>

              <div className="settings__field">
                <span className="settings__label" id="onboarding-avatar-label">
                  头像
                </span>
                {/* 复用现有的 12 个内置头像：向导里再造一套图案，等于同一件事有两个真相 */}
                <div className="avatar-picker__grid" role="group" aria-labelledby="onboarding-avatar-label">
                  {AVATAR_PRESETS.map((preset) => {
                    const value = `preset:${preset.id}`;
                    const active = draft.avatar === value;
                    const Svg = preset.Svg;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`avatar-picker__preset${active ? " avatar-picker__preset--active" : ""}`}
                        aria-pressed={active}
                        aria-label={`${preset.category}头像：${preset.label}`}
                        title={`${preset.category} · ${preset.label}`}
                        onClick={() => patch({ avatar: active ? null : value })}
                        data-testid={`onboarding-avatar-${preset.id}`}
                      >
                        {preset.image === undefined ? (
                          <span className="avatar-picker__preset-icon">
                            {Svg === undefined ? null : <Svg />}
                          </span>
                        ) : (
                          <img
                            className="avatar-picker__preset-image"
                            src={preset.image}
                            alt=""
                            draggable={false}
                          />
                        )}
                        <span className="avatar-picker__preset-label">{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="onboarding__preview">
                  <BotAvatar agent={{ emoji: effectiveBot?.emoji ?? "🤖", avatar: draft.avatar }} size={40} />
                  <span className="settings__hint">{draft.botName.trim() === "" ? DEFAULT_BOT_NAME : draft.botName}</span>
                </div>
              </div>
            </section>

            <section className="onboarding__section" aria-labelledby="onboarding-persona-title">
              <header className="onboarding__section-head">
                <h2 className="onboarding__section-title" id="onboarding-persona-title">
                  人格
                </h2>
                <span className="onboarding__section-hint">决定它怎么说话</span>
              </header>

              <div className="settings__field">
                <span className="settings__label">人格</span>
                <div className="bot-templates">
                  {PRESET_PERSONAS.map((template) => (
                    <button
                      key={template.label}
                      type="button"
                      className="btn btn--ghost btn--sm"
                      aria-pressed={draft.persona === template.text}
                      // 模板只是起点：填进去还能接着改，所以直接覆盖 textarea 的值
                      onClick={() => patch({ persona: template.text })}
                      data-testid={`onboarding-persona-${template.label}`}
                    >
                      {template.label}
                    </button>
                  ))}
                </div>
                <textarea
                  className="settings__textarea onboarding__persona"
                  rows={5}
                  maxLength={4000}
                  placeholder="或者自己写：你是谁、什么风格、怎么工作、不做什么"
                  value={draft.persona}
                  onChange={(event) => patch({ persona: event.target.value })}
                  aria-label="人格"
                  data-testid="onboarding-persona"
                />
              </div>
            </section>

            {status === null ? null : (
              <div
                className={`settings__status settings__status--${status.tone}`}
                role={status.tone === "bad" ? "alert" : "status"}
                data-testid="onboarding-bot-status"
              >
                {status.text}
              </div>
            )}
          </section>
          <div className="onboarding__foot">
            <div className="onboarding__actions">
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => {
                  setStatus(null);
                  patch({ step: 1 });
                }}
                data-testid="onboarding-back"
              >
                上一步
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void saveBot()}
                // 没读到同事就没有可改的那一只：此时放行等于让用户点完什么都没发生
                disabled={busy || effectiveBot === null}
                title={effectiveBot === null ? "先重试读到你的同事，才能往下走。" : undefined}
                data-testid="onboarding-create-bot"
              >
                {busy ? "创建中…" : "下一步"}
              </button>
            </div>
          </div>
          </>
        ) : null}

        {step === 3 ? (
          <>
          <section className="onboarding__body" aria-labelledby="onboarding-title-3">
            <h1 className="onboarding__title" id="onboarding-title-3">
              试一句话
            </h1>
            <p className="onboarding__hint">点下面这句，它会真的发出去。回复就在主界面里流式出现。</p>

            <button
              type="button"
              className="onboarding__example"
              onClick={() => void sendExample()}
              disabled={busy}
              data-testid="onboarding-example"
            >
              <span className="onboarding__example-text">{ONBOARDING_EXAMPLE}</span>
              <span className="onboarding__example-hint">{busy ? "正在发送…" : "点一下发出去"}</span>
            </button>

            {sendError === null ? null : (
              <ErrorState
                title="这句话没发出去"
                detail={sendError}
                onRetry={() => void sendExample()}
                retrying={busy}
                testId="onboarding-send-error"
                retryTestId="onboarding-send-retry"
              />
            )}
          </section>
          <div className="onboarding__foot">
            <div className="onboarding__actions">
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => {
                  setSendError(null);
                  patch({ step: 2 });
                }}
                data-testid="onboarding-back"
              >
                上一步
              </button>
              <button type="button" className="btn btn--ghost" onClick={onSkip} data-testid="onboarding-skip">
                先不试
              </button>
              <button type="button" className="btn" onClick={onFinish} data-testid="onboarding-finish">
                进主界面
              </button>
            </div>
          </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

const STEPS: ReadonlyArray<{ step: OnboardingStep; title: string }> = [
  { step: 1, title: "接上模型" },
  { step: 2, title: "第一位同事" },
  { step: 3, title: "试一句话" },
];
