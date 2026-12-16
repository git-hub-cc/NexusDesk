import { useEffect, useState } from "react";
import { create } from "zustand";
import { chatApi, codexSettingsApi, type ChatProfile, type ChatProfileGroup, type ChatSettings, type CodexSettings } from "@/utils/api";
import { registerSettingsFlusher } from "@/utils/useSettingsAutosave";

const emptyProfile: ChatProfile = { id: "codex", name: "", api: "", model: "", format: "responses" };
const initialSettings: ChatSettings = {
  text: { activeId: "codex", profiles: [] },
  image: { activeId: "codex", profiles: [] },
  imageDefaults: emptyProfile,
};
const SAVE_DELAY = 500;

const useSharedSettings = create(() => ({
  data: initialSettings, loadError: "", warning: "", busy: false, error: "",
}));
let loading: Promise<void> | undefined;
let saving: Promise<void> | undefined;
let timer: number | undefined;
let persisted = initialSettings;

async function flush() {
  if (loading) await loading;
  while (persisted !== useSharedSettings.getState().data) {
    window.clearTimeout(timer);
    if (!saving) {
      const snapshot = useSharedSettings.getState().data;
      useSharedSettings.setState({ busy: true, error: "" });
      saving = chatApi.saveSettings(snapshot).then(() => {
        persisted = snapshot;
      }).catch(reason => {
        useSharedSettings.setState({ error: String(reason) });
        throw reason;
      }).finally(() => {
        saving = undefined;
        useSharedSettings.setState({ busy: false });
      });
    }
    await saving;
  }
}

registerSettingsFlusher(flush);

function commit(data: ChatSettings, delay = SAVE_DELAY, warning = "") {
  useSharedSettings.setState({ data, warning, error: "" });
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { void flush().catch(console.error); }, delay);
}

function loadSettings() {
  if (loading || useSharedSettings.getState().data !== initialSettings) return;
  useSharedSettings.setState({ loadError: "" });
  loading = chatApi.readSettings().then(settings => {
    let corrected = false;
    for (const group of [settings.text, settings.image]) {
      if (group.activeId !== "codex" && !group.profiles.some(item => item.id === group.activeId)) {
        group.activeId = "codex";
        corrected = true;
      }
    }
    if (corrected) commit(settings, 0, "原配置组不存在，已切回 Codex 配置");
    else {
      persisted = settings;
      useSharedSettings.setState({ data: settings });
    }
  }).catch(reason => useSharedSettings.setState({ loadError: String(reason) }))
    .finally(() => { loading = undefined; });
}

export function useChatSettings(mode: "text" | "image", active: boolean) {
  const { data, loadError, warning, busy, error } = useSharedSettings();
  const [codex, setCodex] = useState<CodexSettings | null>(null);
  const [codexError, setCodexError] = useState("");
  const loaded = data !== initialSettings;
  const save = { busy, error, flush };

  useEffect(loadSettings, []);

  useEffect(() => {
    if (!active) return;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void codexSettingsApi.read().then(value => {
        if (request === revision) { setCodex(value); setCodexError(""); }
      }).catch(reason => {
        if (request === revision) { setCodex(null); setCodexError(String(reason)); }
      });
    };
    refresh();
    window.addEventListener("codex-settings-saved", refresh);
    return () => { revision++; window.removeEventListener("codex-settings-saved", refresh); };
  }, [active]);

  const group = data[mode];
  const { activeId, profiles } = group;
  const index = profiles.findIndex(item => item.id === activeId);
  const custom = index >= 0;
  const profile = profiles[index] ?? (mode === "image" ? data.imageDefaults : emptyProfile);
  const editGroup = (edit: (current: ChatProfileGroup) => ChatProfileGroup, delay = SAVE_DELAY) => {
    const latest = useSharedSettings.getState().data;
    const current = latest[mode];
    const next = edit(current);
    if (next !== current) commit({ ...latest, [mode]: next }, delay);
  };
  const changeGroup = (id: string) => editGroup(current =>
    id === "codex" || current.profiles.some(item => item.id === id) ? { ...current, activeId: id } : current);
  const remove = () => editGroup(current => current.activeId !== activeId ? current : {
    activeId: "codex", profiles: current.profiles.filter(item => item.id !== activeId),
  });
  const add = () => editGroup(current => {
    const id = crypto.randomUUID();
    return { activeId: id, profiles: [...current.profiles, { ...emptyProfile, id, name: `配置 ${current.profiles.length + 1}` }] };
  });
  const moveUp = () => editGroup(current => {
    const position = current.profiles.findIndex(item => item.id === activeId);
    if (position <= 0 || current.activeId !== activeId) return current;
    const items = [...current.profiles];
    [items[position - 1], items[position]] = [items[position], items[position - 1]];
    return { ...current, profiles: items };
  });
  const update = (patch: Partial<ChatProfile>) => {
    if (custom) {
      editGroup(current => current.activeId !== activeId ? current : {
        ...current, profiles: current.profiles.map(item => item.id === activeId ? { ...item, ...patch } : item),
      });
    } else if (mode === "image") {
      const latest = useSharedSettings.getState().data;
      if (latest.image.activeId === "codex") commit({ ...latest, imageDefaults: { ...latest.imageDefaults, ...patch } });
    }
  };
  const problem = loadError || save.error || (custom
    ? !profile.api.trim() ? "请填写 API 地址" : mode === "text" && !profile.model.trim() ? "请填写对话模型" : ""
    : codexError || (codex && !codex.model.trim() ? "请先在 Codex 设置中配置模型" : ""));
  const ready = loaded && (custom || !!codex) && !problem;
  const label = loadError ? "读取配置失败" : save.error ? "配置保存失败" : problem ? "配置未完成"
    : !ready ? "读取配置中" : custom ? profile.name || "未命名配置" : "Codex 配置";
  return { data, loaded, ready, label, problem, warning, save, codex, profile, custom, group, index, update, changeGroup, add, remove, moveUp };
}
