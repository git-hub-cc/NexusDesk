import { isRecord } from "@/utils/jsonTypes";
import { useEffect, useState } from "react";
import { codexSettingsApi, type CodexApiProfile, type CodexNewlineShortcut, type CodexSettings } from "@/utils/api";
import { settingsStorage } from "@/utils/globalSettings";
import { AUTO_REVIEW_COMMIT_PLACEHOLDER, AUTO_REVIEW_PROMPT_KEY, DEFAULT_AUTO_REVIEW_PROMPT, resolveAutoReviewPrompt } from "@/features/codex/utils/codexReview";
import { DEFAULT_BROWSER_MCP_PROMPT, readCodexBrowserMcpEnabled, useCodexBrowserMcp, useCodexBrowserMcpPrompt } from "@/hooks/useCodexBrowserMcp";
import { readSettingsDraft, useSettingsAutosave, waitForSettingsSave } from "@/utils/useSettingsAutosave";
import { SettingsPage } from "./SettingsPage";

const DRAFT_KEY = "nexusdesk.settingsDraft:codex";

function isCodexProfile(value: unknown): value is CodexApiProfile {
  return isRecord(value) && typeof value.id === "string" && typeof value.name === "string"
    && typeof value.model === "string" && typeof value.proxyUrl === "string"
    && (value.models === undefined
      || (Array.isArray(value.models) && value.models.every(model => typeof model === "string")))
    && (value.apiKey == null || typeof value.apiKey === "string")
    && (value.apiKeyConfigured === undefined || typeof value.apiKeyConfigured === "boolean")
    && (value.apiKeySourceIds === undefined
      || (Array.isArray(value.apiKeySourceIds) && value.apiKeySourceIds.every(id => typeof id === "string")));
}

function restoreSettings(settings: CodexSettings, draft: Record<string, unknown>): CodexSettings {
  return {
    ...settings,
    profiles: Array.isArray(draft.profiles) && draft.profiles.length > 0 && draft.profiles.every(isCodexProfile)
      ? draft.profiles : settings.profiles,
    activeProfileId: typeof draft.activeProfileId === "string" ? draft.activeProfileId : settings.activeProfileId,
    timeoutFallback: typeof draft.timeoutFallback === "boolean" ? draft.timeoutFallback : settings.timeoutFallback,
    timeoutSeconds: typeof draft.timeoutSeconds === "number" && Number.isFinite(draft.timeoutSeconds)
      ? draft.timeoutSeconds : settings.timeoutSeconds,
    pingRetryEnabled: typeof draft.pingRetryEnabled === "boolean" ? draft.pingRetryEnabled : settings.pingRetryEnabled,
    pingRetryLimit: typeof draft.pingRetryLimit === "number" && Number.isInteger(draft.pingRetryLimit)
      && draft.pingRetryLimit >= 1 && draft.pingRetryLimit <= 100 ? draft.pingRetryLimit : settings.pingRetryLimit,
    idleRetryEnabled: typeof draft.idleRetryEnabled === "boolean" ? draft.idleRetryEnabled : settings.idleRetryEnabled,
    idleRetrySeconds: typeof draft.idleRetrySeconds === "number" && Number.isInteger(draft.idleRetrySeconds)
      && draft.idleRetrySeconds >= 1 && draft.idleRetrySeconds <= 3600 ? draft.idleRetrySeconds : settings.idleRetrySeconds,
    errorFallback: typeof draft.errorFallback === "boolean" ? draft.errorFallback : settings.errorFallback,
    errorLimit: typeof draft.errorLimit === "number" && Number.isFinite(draft.errorLimit) ? draft.errorLimit : settings.errorLimit,
    imagegenTrust: typeof draft.imagegenTrust === "boolean" ? draft.imagegenTrust : settings.imagegenTrust,
    trustMode: typeof draft.trustMode === "boolean" ? draft.trustMode : settings.trustMode,
    useWebscoutSearch: typeof draft.useWebscoutSearch === "boolean" ? draft.useWebscoutSearch : settings.useWebscoutSearch,
    showTooltips: typeof draft.showTooltips === "boolean" ? draft.showTooltips : settings.showTooltips,
    newlineShortcut: draft.newlineShortcut === "shift-enter" || draft.newlineShortcut === "alt-enter"
      ? draft.newlineShortcut : settings.newlineShortcut,
    checkForUpdateOnStartup: typeof draft.checkForUpdateOnStartup === "boolean"
      ? draft.checkForUpdateOnStartup : settings.checkForUpdateOnStartup,
  };
}

export function CodexSettings() {
  const [profiles, setProfiles] = useState<CodexApiProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState("");
  const [timeoutFallback, setTimeoutFallback] = useState(false);
  const [timeoutSeconds, setTimeoutSeconds] = useState(60);
  const [pingRetryEnabled, setPingRetryEnabled] = useState(false);
  const [pingRetryLimit, setPingRetryLimit] = useState(5);
  const [idleRetryEnabled, setIdleRetryEnabled] = useState(false);
  const [idleRetrySeconds, setIdleRetrySeconds] = useState(30);
  const [errorFallback, setErrorFallback] = useState(false);
  const [errorLimit, setErrorLimit] = useState(3);
  const selected = profiles.find(profile => profile.id === activeProfileId);
  const model = selected?.model.trim() ?? "";
  const models = [...new Set([...(selected?.models ?? []), model].map(value => value.trim()).filter(Boolean))];
  const proxyUrl = selected?.proxyUrl ?? "";
  const apiKey = selected?.apiKey ?? "";
  const apiKeyConfigured = selected?.apiKeyConfigured ?? false;
  const [imagegenProxyUrl, setImagegenProxyUrl] = useState("");
  const [imagegenApiKey, setImagegenApiKey] = useState("");
  const [imagegenApiKeyConfigured, setImagegenApiKeyConfigured] = useState(false);
  const [imagegenTrust, setImagegenTrust] = useState(false);
  const updateProfile = (patch: Partial<CodexApiProfile>) => setProfiles(items => items.map(profile => profile.id === activeProfileId ? { ...profile, ...patch } : profile));
  const [trustMode, setTrustMode] = useState(false);
  const [useWebscoutSearch, setUseWebscoutSearch] = useState(false);
  const [browserMcpEnabled, setBrowserMcpEnabled] = useCodexBrowserMcp();
  const [browserMcpPrompt, setBrowserMcpPrompt] = useCodexBrowserMcpPrompt();
  const [savingBrowserMcp, setSavingBrowserMcp] = useState(false);
  const [browserMcpError, setBrowserMcpError] = useState("");
  const [showTooltips, setShowTooltips] = useState(true);
  const [newlineShortcut, setNewlineShortcut] = useState<CodexNewlineShortcut | null>("shift-enter");
  const [checkForUpdateOnStartup, setCheckForUpdateOnStartup] = useState(true);
  const [autoReview, setAutoReview] = useState(settingsStorage.getItem("nexusdesk.codex.autoReview") === "true");
  const [autoReviewPrompt, setAutoReviewPrompt] = useState(() => resolveAutoReviewPrompt(settingsStorage.getItem(AUTO_REVIEW_PROMPT_KEY)));
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const inputClass = "w-full min-w-0 rounded-sm ide-control px-2 py-1.5";

  useEffect(() => {
    let active = true;
    void waitForSettingsSave(DRAFT_KEY).then(() => codexSettingsApi.read()).then(settings => {
      if (!active) return;
      const draft = readSettingsDraft(DRAFT_KEY);
      const restored = restoreSettings(settings, draft);
      const groups = restored.profiles;
      setProfiles(groups);
      setActiveProfileId(groups.some(profile => profile.id === restored.activeProfileId) ? restored.activeProfileId : groups[0]?.id ?? "");
      setImagegenProxyUrl(typeof draft.imagegenProxyUrl === "string" ? draft.imagegenProxyUrl : restored.imagegenProxyUrl);
      setImagegenApiKey(typeof draft.imagegenApiKey === "string" ? draft.imagegenApiKey : "");
      setImagegenApiKeyConfigured(restored.imagegenApiKeyConfigured);
      setImagegenTrust(restored.imagegenTrust);
      setTimeoutFallback(restored.timeoutFallback ?? false);
      setTimeoutSeconds(restored.timeoutSeconds ?? 60);
      setPingRetryEnabled(restored.pingRetryEnabled);
      setPingRetryLimit(restored.pingRetryLimit);
      setIdleRetryEnabled(restored.idleRetryEnabled);
      setIdleRetrySeconds(restored.idleRetrySeconds);
      setErrorFallback(restored.errorFallback ?? false);
      setErrorLimit(restored.errorLimit ?? 3);
      setTrustMode(restored.trustMode);
      setUseWebscoutSearch(restored.useWebscoutSearch);
      setShowTooltips(restored.showTooltips);
      setNewlineShortcut(restored.newlineShortcut);
      setCheckForUpdateOnStartup(restored.checkForUpdateOnStartup);
      setLoaded(true);
    }).catch(reason => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, []);

  const { busy, error: saveError } = useSettingsAutosave(DRAFT_KEY, { profiles, activeProfileId, timeoutFallback, timeoutSeconds, pingRetryEnabled, pingRetryLimit, idleRetryEnabled, idleRetrySeconds, errorFallback, errorLimit, model, proxyUrl, apiKey: apiKey || undefined, imagegenProxyUrl, imagegenApiKey: imagegenApiKey || undefined, imagegenTrust, trustMode, useWebscoutSearch, showTooltips, newlineShortcut, checkForUpdateOnStartup }, loaded, codexSettingsApi.save);

  const renderConnection = (connection: {
    prefix: string;
    url: string;
    key: string;
    keyConfigured: boolean;
    setUrl: (value: string) => void;
    setKey: (value: string) => void;
  }) => <div className="grid gap-4">
    <label className="grid gap-1">{connection.prefix}代理 / API 基础地址<input className={inputClass} value={connection.url} onChange={event => connection.setUrl(event.target.value)} placeholder="https://api.openai.com/v1（留空使用默认提供方）" spellCheck={false} /></label>
    <label className="grid gap-1">{connection.prefix}API Key<input className={inputClass} type="password" value={connection.key} onChange={event => connection.setKey(event.target.value)} placeholder={connection.keyConfigured || connection.key.trim() ? "sk-xxxx（已配置；留空保留当前密钥）" : "sk-xxxx"} autoComplete="new-password" /></label>
  </div>;

  const addProfile = () => {
    const id = crypto.randomUUID();
    setProfiles(items => [...items, selected ? {
      ...selected,
      id,
      name: `${selected.name}（2）`,
      apiKeySourceIds: [selected.id, ...(selected.apiKeySourceIds ?? [])],
    } : { id, name: `配置 ${items.length + 1}`, model: "", proxyUrl: "" }]);
    setActiveProfileId(id);
  };

  const changeBrowserMcp = async (enabled: boolean) => {
    setSavingBrowserMcp(true);
    setBrowserMcpError("");
    try {
      setBrowserMcpEnabled(enabled);
      if (await readCodexBrowserMcpEnabled() !== enabled) {
        throw new Error("保存值已变更，请重新选择。");
      }
    } catch (reason) {
      setBrowserMcpError(`无法确认浏览器 MCP 设置已保存：${String(reason)}`);
    } finally {
      setSavingBrowserMcp(false);
    }
  };

  useEffect(() => {
    settingsStorage.setItem("nexusdesk.codex.autoReview", String(autoReview));
    settingsStorage.setItem(AUTO_REVIEW_PROMPT_KEY, autoReviewPrompt);
    window.dispatchEvent(new Event("global-settings-changed"));
  }, [autoReview, autoReviewPrompt]);

  return <SettingsPage title="Codex" description="配置 Codex CLI 使用的模型、兼容 API 地址和 API Key。" onKeyDown={event => event.stopPropagation()}>
    <fieldset disabled={!loaded} className="flex flex-col gap-4 text-ui-title">
      <div className="grid gap-2">
        <label className="grid gap-1"><span className="flex flex-wrap items-baseline gap-x-2">当前配置组<span className="text-ui-sm/4 text-ide-text-secondary">需要新开窗口才生效</span></span><select className={inputClass} value={activeProfileId} onChange={event => setActiveProfileId(event.target.value)}>{profiles.map((profile, index) => <option key={profile.id} value={profile.id}>{index + 1}. {profile.name || "未命名配置"}</option>)}</select></label>
        <div className="flex flex-wrap gap-3">
          <button type="button" className="rounded-sm ide-button ide-button-secondary px-3 py-1.5" onClick={addProfile}>新增配置</button>
          <button type="button" disabled={profiles.length <= 1} className="rounded-sm ide-button ide-button-secondary px-3 py-1.5" onClick={() => { const remaining = profiles.filter(profile => profile.id !== activeProfileId); setProfiles(remaining); setActiveProfileId(remaining[0].id); }}>删除当前配置</button>
          <button type="button" disabled={profiles.findIndex(profile => profile.id === activeProfileId) <= 0} className="rounded-sm ide-button ide-button-secondary px-3 py-1.5" onClick={() => setProfiles(items => { const next = [...items]; const index = next.findIndex(profile => profile.id === activeProfileId); if (index > 0) [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}>优先级上移</button>
        </div>
      </div>
      <label className="grid gap-1">配置名称<input className={inputClass} value={selected?.name ?? ""} onChange={event => updateProfile({ name: event.target.value })} /></label>
      <div className="grid gap-2">
        <label className="grid gap-1">
          <span className="flex flex-wrap items-baseline gap-x-2">当前模型<span className="text-ui-sm/4 text-ide-text-secondary">新开的 Codex 会话生效</span></span>
          <select className={inputClass} value={model} onChange={event => updateProfile({ model: event.target.value, models })}>
            <option value="">使用默认模型</option>
            {models.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <form key={activeProfileId} className="flex flex-wrap items-end gap-3" onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const name = String(new FormData(form).get("model") ?? "").trim();
          if (!name) return;
          updateProfile({ model: name, models: models.includes(name) ? models : [...models, name] });
          form.reset();
        }}>
          <label className="grid flex-1 gap-1">模型名称<input name="model" className={inputClass} placeholder="例如 gpt-5-codex" required spellCheck={false} /></label>
          <button type="submit" className="rounded-sm ide-button ide-button-secondary px-3 py-1.5">添加模型</button>
          <button type="button" disabled={!model} className="rounded-sm ide-button ide-button-secondary px-3 py-1.5" onClick={() => {
            const remaining = models.filter(name => name !== model);
            updateProfile({ models: remaining, model: remaining[0] ?? "" });
          }}>删除当前模型</button>
        </form>
      </div>
      {renderConnection({
        prefix: "", url: proxyUrl, key: apiKey, keyConfigured: apiKeyConfigured,
        setUrl: value => updateProfile({ proxyUrl: value }),
        setKey: value => updateProfile({ apiKey: value }),
      })}
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5 accent-ide-accent" checked={errorFallback} onChange={event => setErrorFallback(event.target.checked)} /><span>错误过多自动降级<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">同一请求在当前组发生网络错误或 HTTP 4xx/5xx 时重试，达到错误上限后按列表顺序尝试备用组，每组分别计数。已开始返回正文后不重试、不切换。</span></span></label>
      {errorFallback && <label className="grid gap-1">错误上限（次）<input type="number" min={1} max={20} className={inputClass} value={errorLimit} onChange={event => { const value = event.target.valueAsNumber; if (Number.isInteger(value) && value >= 1 && value <= 20) setErrorLimit(value); }} /><span className="text-ui-sm/4 text-ide-text-secondary">默认 3 次，包含首次失败；设为 1 时首次错误即切换。到达最后一组后，失败直接返回。若同时开启超时降级，超时会直接切换，无需等待错误次数达到上限。</span></label>}
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5 accent-ide-accent" checked={timeoutFallback} onChange={event => setTimeoutFallback(event.target.checked)} /><span>超时自动降级<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">仅对 NexusDesk 启动的 Codex CLI 生效。先使用当前组，超时后按列表顺序尝试其余已填写模型、地址和密钥的组，超时后直接切换到下一组。已开始返回正文后不切换。</span></span></label>
      {timeoutFallback && <label className="grid gap-1">等待响应超时（秒）<input type="number" min={1} max={3600} className={inputClass} value={timeoutSeconds} onChange={event => { const value = event.target.valueAsNumber; if (Number.isInteger(value) && value >= 1 && value <= 3600) setTimeoutSeconds(value); }} /><span className="text-ui-sm/4 text-ide-text-secondary">默认 60 秒，包含连接、响应头和首块正文等待时间。切换当前组后请重新启动 Codex；备用组设置在下一次请求生效。</span></label>}
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5 accent-ide-accent" checked={pingRetryEnabled} onChange={event => setPingRetryEnabled(event.target.checked)} /><span>连续 Ping 重试<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">连续收到指定次数的心跳时中断响应。</span></span></label>
      {pingRetryEnabled && <label className="grid gap-1">连续 Ping 上限（次）<input type="number" min={1} max={100} className={inputClass} value={pingRetryLimit} onChange={event => { const value = event.target.valueAsNumber; if (Number.isInteger(value) && value >= 1 && value <= 100) setPingRetryLimit(value); }} /></label>}
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5 accent-ide-accent" checked={idleRetryEnabled} onChange={event => setIdleRetryEnabled(event.target.checked)} /><span>无输出重试<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">达到设定时间仍未收到数据时中断响应。</span></span></label>
      {idleRetryEnabled && <label className="grid gap-1">无输出阈值（秒）<input type="number" min={1} max={3600} className={inputClass} value={idleRetrySeconds} onChange={event => { const value = event.target.valueAsNumber; if (Number.isInteger(value) && value >= 1 && value <= 3600) setIdleRetrySeconds(value); }} /></label>}
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={trustMode} onChange={event => setTrustMode(event.target.checked)} />
        <span><span className="block">信任模式</span><span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">允许 Codex 不受沙箱限制地访问系统。</span></span>
      </label>
      <div className="grid gap-1">
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={useWebscoutSearch} onChange={event => setUseWebscoutSearch(event.target.checked)} aria-describedby="codex-webscout-help" />
          <span>停用内置搜索，改用 webscout-mcp</span>
        </label>
        <div id="codex-webscout-help" className="pl-5 text-ui-sm/4 text-ide-text-secondary">
          对 NexusDesk 新启动的 Codex 会话生效。首次使用前请运行 <code>python -m pip install webscout-mcp</code>。
        </div>
      </div>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={browserMcpEnabled} disabled={savingBrowserMcp} onChange={event => void changeBrowserMcp(event.target.checked)} aria-describedby="codex-browser-mcp-help" />
        <span><span className="block">网页会话启用浏览器 MCP</span><span id="codex-browser-mcp-help" className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">勾选后显示“打开 Codex 并打开新网页”按钮。需要本机 Node.js 22 或更高版本。</span>
          {savingBrowserMcp && <span role="status" className="block text-ui-sm/4 text-ide-text-secondary">正在保存浏览器 MCP 设置…</span>}
          {browserMcpError && <span role="alert" className="block text-ui-sm/4 text-ide-status-red">{browserMcpError}</span>}
        </span>
      </label>
      {browserMcpEnabled && <label className="ml-6 grid gap-1 border-l border-ide-panel-border pl-3">
        网页会话提示词
        <textarea className={`${inputClass} min-h-20 resize-y`} value={browserMcpPrompt} onChange={event => setBrowserMcpPrompt(event.target.value)} placeholder={DEFAULT_BROWSER_MCP_PROMPT} spellCheck={false} />
        <span className="text-ui-sm/4 text-ide-text-secondary">打开 Codex 并打开新网页时自动填入，按 Enter 发送。留空使用默认提示词。</span>
      </label>}
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={autoReview} onChange={event => setAutoReview(event.target.checked)} />
        <span><span className="block">自动审核模式</span><span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">开启后，在底部面板点击审核按钮，提交未忽略的变更并填入审核提示词，按 Enter 发送。</span></span>
      </label>
      {autoReview && <label className="ml-6 grid gap-1 border-l border-ide-panel-border pl-3"><textarea aria-label="自动审核提示词" className={`${inputClass} min-h-20 resize-y`} value={autoReviewPrompt} onChange={event => setAutoReviewPrompt(event.target.value)} placeholder={DEFAULT_AUTO_REVIEW_PROMPT} spellCheck={false} />
          <span className="text-ui-sm/4 text-ide-text-secondary">在提示词中用 <code>{AUTO_REVIEW_COMMIT_PLACEHOLDER}</code> 标记提交编号的位置。留空使用默认提示词。</span>
        </label>}
      <label className="grid gap-1">
        换行快捷键
        <select className={inputClass} value={newlineShortcut ?? ""} onChange={event => {
          const value = event.target.value;
          if (value === "shift-enter" || value === "alt-enter") setNewlineShortcut(value);
        }}>
          {newlineShortcut === null && <option value="" disabled>自定义（Codex 配置文件）</option>}
          <option value="shift-enter">Shift+Enter（默认）</option>
          <option value="alt-enter">Alt+Enter</option>
        </select>
        <span className="text-ui-sm/4 text-ide-text-secondary">重新启动 Codex 会话后生效。</span>
      </label>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={showTooltips} onChange={event => setShowTooltips(event.target.checked)} />
        <span><span className="block">显示提示信息</span><span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">控制 Codex TUI 是否显示提示信息。</span></span>
      </label>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={checkForUpdateOnStartup} onChange={event => setCheckForUpdateOnStartup(event.target.checked)} />
        <span><span className="block">启动时检查新版本</span><span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">控制 Codex 启动时是否显示版本更新提示。</span></span>
      </label>
      <div className="grid gap-4 border-t border-ide-panel-border pt-4">
        {renderConnection({
          prefix: "ImageGen Skill ", url: imagegenProxyUrl, key: imagegenApiKey,
          keyConfigured: imagegenApiKeyConfigured, setUrl: setImagegenProxyUrl, setKey: setImagegenApiKey,
        })}
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={imagegenTrust} onChange={event => setImagegenTrust(event.target.checked)} />
          <span><span className="block">默认信任 ImageGen</span><span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">开启后，你要求生成图片时，Codex 可以直接使用 ImageGen 命令行，无需再次确认。以上设置对 NexusDesk 新启动的 Codex 会话生效。</span></span>
        </label>
      </div>
      {(error || saveError) && <p role="alert" className="break-all text-ide-status-red">{error || saveError}</p>}
      {busy && <p className="text-ui-sm/4 text-ide-text-secondary" role="status">正在保存…</p>}
    </fieldset>
  </SettingsPage>;
}
