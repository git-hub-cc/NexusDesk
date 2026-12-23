import { useEffect, useState } from "react";
import { SettingsPage } from "./SettingsPage";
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
  const [theme, setTheme] = useState<ThemeId>(() => {
    const saved = settingsStorage.getItem(THEME_KEY);
    return themes.some(item => item.id === saved) ? saved as ThemeId : "dark";
  });

  useEffect(() => { applyTheme(theme); }, [theme]);

  const changeTheme = (next: ThemeId) => {
    setTheme(next);
    settingsStorage.setItem(THEME_KEY, next);
  };

  return <SettingsPage title="基本设置" description="配置 NexusDesk 的外观和常用显示选项。">
    <div className="flex flex-col gap-1 text-ui-title">
        <label htmlFor="theme-select" className="font-medium">主题配色</label>
        <select id="theme-select" className="w-full rounded-sm ide-control px-2 py-1.5" value={theme} onChange={event => changeTheme(event.target.value as ThemeId)}>
          {themes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
    </div>
  </SettingsPage>;
}
