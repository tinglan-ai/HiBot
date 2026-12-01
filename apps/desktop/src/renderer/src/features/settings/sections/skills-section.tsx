import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SkillDetail, SkillSummary } from "@hibot/protocol";
import { ErrorState } from "../../../components/feedback.js";
import { ApiError, type HibotClient } from "../../../lib/client.js";
import { errorText } from "../../../lib/error.js";

const INVALID_REASON_LABEL: Record<NonNullable<SkillSummary["invalidReason"]>, string> = {
  missing_skill_md: "缺少 SKILL.md",
  missing_frontmatter: "缺少 frontmatter",
  bad_frontmatter: "frontmatter 格式错误",
  missing_name: "缺少 name",
  name_mismatch: "name 与技能 id 不匹配",
  empty_body: "正文为空",
  body_too_large: "正文超过大小限制",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function importError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return "这个技能已存在。";
    if (error.status === 400) return errorText(error) || "导入文件格式不合法。";
  }
  return errorText(error);
}

async function readFiles(files: FileList): Promise<Array<{ path: string; content: string }>> {
  const entries: Array<{ path: string; content: string }> = [];
  for (const file of Array.from(files)) {
    const path = file.webkitRelativePath || file.name;
    if (path.split(/[\\/]/u).some((part) => part.toLowerCase() === "scripts")) {
      throw new Error("技能不支持 scripts/ 目录。");
    }
    if (!path.endsWith(".md")) continue;
    const normalized = path.replaceAll("\\", "/");
    const parts = normalized.split("/");
    const marker = parts.findIndex((part) => part === "SKILL.md");
    const referenceIndex = parts.findIndex((part) => part === "references");
    const idIndex = marker > 0 ? marker - 1 : referenceIndex > 0 ? referenceIndex - 1 : -1;
    const content = await file.text();
    if (idIndex >= 0) {
      entries.push({ path: parts.slice(idIndex).join("/"), content });
    } else if (parts.at(-1) === "SKILL.md") {
      const name = /^name:\s*([a-z0-9-]+)\s*$/imu.exec(content)?.[1];
      if (name === undefined) throw new Error("单独导入 SKILL.md 时，frontmatter 必须包含合法 name。");
      entries.push({ path: `${name}/SKILL.md`, content });
    }
  }
  return entries;
}

export function SkillsSection({ client, agentId }: { client: HibotClient; agentId: string | null }): React.JSX.Element {
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoadError(null);
    try {
      const next = (await client.listSkills(agentId ?? undefined)).toSorted((a, b) => a.id.localeCompare(b.id));
      setSkills(next);
      setSelectedId((current) => (current !== null && next.some((skill) => skill.id === current) ? current : next[0]?.id ?? null));
    } catch (error) {
      setLoadError(errorText(error));
    }
  }, [agentId, client]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      return;
    }
    let active = true;
    setLoadingDetail(true);
    void client.getSkill(selectedId).then((next) => {
      if (active) setDetail(next);
    }).catch((error: unknown) => {
      if (active && !skills?.find((skill) => skill.id === selectedId)?.missingFile) {
        setActionError(errorText(error));
      }
    }).finally(() => {
      if (active) setLoadingDetail(false);
    });
    return () => { active = false; };
  }, [client, selectedId]);

  const selected = useMemo(() => skills?.find((skill) => skill.id === selectedId) ?? null, [selectedId, skills]);
  const displayedDetail = detail ?? (selected?.missingFile ? {
    ...selected,
    body: "",
    references: [],
    path: selected.path ?? "",
  } : null);

  async function toggle(skill: SkillSummary): Promise<void> {
    if (agentId === null || !skill.valid) return;
    setBusyId(skill.id);
    setActionError(null);
    try {
      if (skill.enabled) await client.disableSkill(skill.id, agentId);
      else await client.enableSkill(skill.id, agentId);
      await load();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(id: string): Promise<void> {
    setBusyId(id);
    setActionError(null);
    try {
      await client.removeSkill(id);
      setConfirmDelete(null);
      if (selectedId === id) setDetail(null);
      await load();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyId(null);
    }
  }

  async function importSelected(files: FileList | null): Promise<void> {
    if (files === null || files.length === 0) return;
    setActionError(null);
    try {
      const payload = await readFiles(files);
      if (!payload.some((file) => file.path.endsWith("/SKILL.md"))) throw new Error("请选择含 SKILL.md 的技能目录或文件。");
      await client.importSkill(payload);
      await load();
    } catch (error) {
      setActionError(importError(error));
    } finally {
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <section className="skills-settings" aria-labelledby="settings-skills-title" data-testid="settings-skills">
      <div className="skills-settings__header">
        <div>
          <h3 className="appearance__title" id="settings-skills-title">技能</h3>
          <p className="settings__intro">管理可供当前 Bot 调用的本地技能。</p>
        </div>
        <div className="skills-settings__import-actions">
          <label className="btn btn--ghost btn--sm skills-settings__import">
            导入目录
            <input ref={inputRef} type="file" multiple accept=".md" {...{ webkitdirectory: "" }} onChange={(event) => void importSelected(event.target.files)} />
          </label>
          <label className="btn btn--ghost btn--sm skills-settings__import">
            选 SKILL.md
            <input type="file" accept=".md" onChange={(event) => void importSelected(event.target.files)} />
          </label>
        </div>
      </div>
      {loadError !== null ? <ErrorState title="没能读到技能" detail={loadError} onRetry={() => void load()} retrying={skills === null} testId="settings-skills-error" retryTestId="settings-skills-retry" /> : null}
      {skills === null && loadError === null ? <p className="settings__hint" data-testid="settings-skills-loading">正在读取技能…</p> : null}
      {skills !== null && skills.length === 0 ? <p className="settings__hint">还没有技能。可以导入包含 SKILL.md 的目录。</p> : null}
      {skills !== null && skills.length > 0 ? (
        <div className="skills-settings__layout">
          <div className="skills-settings__list" role="list" aria-label="技能列表">
            {skills.map((skill) => (
              <article key={skill.id} role="listitem" className={`skill-row${selectedId === skill.id ? " skill-row--selected" : ""}`} data-testid="skill-row" data-skill-id={skill.id} onClick={() => setSelectedId(skill.id)}>
                <button type="button" className="skill-row__main" onClick={() => setSelectedId(skill.id)}>
                  <strong>{skill.name || skill.id}</strong>
                  <span>{skill.description || "无描述"}</span>
                  <small>{skill.id} · {formatBytes(skill.bodyBytes)} · {skill.tools.length} 个工具</small>
                </button>
                <span className={`skill-row__state${skill.enabled ? " skill-row__state--on" : ""}`}>{skill.valid ? (skill.enabled ? "已启用" : "未启用") : "无效"}</span>
                {skill.invalidReason ? <span className="skill-row__invalid">{INVALID_REASON_LABEL[skill.invalidReason]}</span> : null}
                <input type="checkbox" className="settings__checkbox" checked={skill.enabled === true} disabled={agentId === null || !skill.valid || busyId === skill.id} onChange={() => void toggle(skill)} aria-label={`${skill.name || skill.id} 启用`} />
                <button type="button" className="btn btn--ghost btn--sm skill-row__delete" onClick={(event) => { event.stopPropagation(); setConfirmDelete(skill.id); }} disabled={busyId === skill.id} aria-label={`删除 ${skill.name || skill.id}`}>删除</button>
              </article>
            ))}
          </div>
          <div className="skill-detail" data-testid="skill-detail">
            {selected === null ? <p className="settings__hint">选择一个技能查看详情。</p> : loadingDetail && displayedDetail === null ? <p className="settings__hint">正在读取技能详情…</p> : displayedDetail === null ? <p className="settings__hint">暂时无法读取详情。</p> : (
              <>
                <h4>{displayedDetail.name || displayedDetail.id}</h4>
                <dl className="skill-detail__facts"><div><dt>路径</dt><dd>{displayedDetail.path}</dd></div><div><dt>正文</dt><dd>{formatBytes(displayedDetail.bodyBytes)}</dd></div></dl>
                {!displayedDetail.valid && displayedDetail.invalidReason ? <p className="skill-detail__invalid" role="alert">无效：{INVALID_REASON_LABEL[displayedDetail.invalidReason]}</p> : null}
                {displayedDetail.unknownTools?.length ? <p className="settings__hint">未知工具：{displayedDetail.unknownTools.join("、")}</p> : null}
                {displayedDetail.ignoredKeys?.length ? <p className="settings__hint">已忽略字段：{displayedDetail.ignoredKeys.join("、")}</p> : null}
                <h5>references</h5>
                {displayedDetail.references.length ? <ul className="skill-detail__references">{displayedDetail.references.map((reference) => <li key={reference}>{reference}</li>)}</ul> : <p className="settings__hint">无 references 文件</p>}
                <pre className="skill-detail__body">{displayedDetail.body || "（无正文）"}</pre>
              </>
            )}
          </div>
        </div>
      ) : null}
      {actionError !== null ? <p className="settings__error" role="alert" data-testid="skills-error">{actionError}</p> : null}
      {agentId === null ? <p className="settings__hint">当前没有选中的 Bot，启用开关暂不可用。</p> : null}
      {confirmDelete !== null ? <div className="bot-confirm" role="alert" data-testid="skill-delete-confirm"><span>删除「{skills?.find((skill) => skill.id === confirmDelete)?.name ?? confirmDelete}」？</span><span className="bot-confirm__actions"><button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirmDelete(null)}>取消</button><button type="button" className="btn btn--sm btn--danger-solid" onClick={() => void remove(confirmDelete)}>删除</button></span></div> : null}
    </section>
  );
}

export { INVALID_REASON_LABEL, formatBytes };
