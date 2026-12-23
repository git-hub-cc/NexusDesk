import { useEffect, useState } from "react";
import { SettingsPage } from "./SettingsPage";
import { useGlobalPreference } from "@/hooks/usePersistentState";
import { settingsStorage } from "@/utils/globalSettings";

const THEME_KEY = "nexusdesk.theme";
const themes = [
  { id: "dark", name: "深岩灰" },
  { id: "light", name: "云雾白" },
  { id: "ocean", name: "深海蓝" },
  { id: "forest", name: "森林绿" },
  { id: "contrast", name: "高对比" },
] as const;
type ThemeId = typeof themes[number]["id"];

function applyTheme(theme: ThemeId) {
  document.documentElement.dataset.theme = theme;
}

export function BasicSettings() {
  const [debugMode, setDebugMode] = useGlobalPreference("nexusdesk.debugMode", value => value === true);
  const [theme, setTheme] = useState<ThemeId>(() => {
    const saved = settingsStorage.getItem(THEME_KEY);
    return themes.some(item => item.id === saved) ? saved as ThemeId : "dark";
  });

  useEffect(() => { applyTheme(theme); }, [theme]);

  const changeTheme = (next: ThemeId) => {
    setTheme(next);
    settingsStorage.setItem(THEME_KEY, next);
  };

  const changeDebugMode = (enabled: boolean) => {
    setDebugMode(enabled);
  };

  return <SettingsPage title="基本设置" description="配置 NexusDesk 的外观和常用显示选项。">
    <div className="flex flex-col gap-1 text-ui-title">
        <label htmlFor="theme-select" className="font-medium">主题配色</label>
        <select id="theme-select" className="w-full rounded-sm ide-control px-2 py-1.5" value={theme} onChange={event => changeTheme(event.target.value as ThemeId)}>
          {themes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
    </div>
    <label className="mt-6 flex items-start gap-2 text-ui-title">
      <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={debugMode} onChange={event => changeDebugMode(event.target.checked)} />
      <span>按 F12 开启页面调试<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">开启后，按 F12 切换整个 NexusDesk 页面的开发者工具。此快捷键会由应用接管。</span></span>
    </label>
  </SettingsPage>;
}
