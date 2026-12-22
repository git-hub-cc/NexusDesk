import { useEffect, useState } from "react";
import { Palette } from "lucide-react";
import { SettingsPage } from "./SettingsPage";
import { settingsStorage } from "@/utils/globalSettings";

const THEME_KEY = "nexusdesk.theme";
const themes = [
  { id: "dark", name: "深色默认", description: "低亮度背景与明亮文字，适合长时间使用。" },
  { id: "light", name: "明亮浅色", description: "浅色背景与深色文字，适合明亮环境。" },
  { id: "ocean", name: "深海蓝", description: "蓝黑背景与青蓝强调色，层次清晰。" },
  { id: "forest", name: "森林绿", description: "深绿背景与暖白文字，突出绿色操作状态。" },
  { id: "contrast", name: "高对比", description: "接近黑白的配色，强化文字与背景差异。" },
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
    <section aria-labelledby="theme-heading" className="rounded-lg border border-ide-border bg-ide-surface p-4">
      <div className="mb-4 flex items-start gap-3">
        <Palette size={20} className="mt-0.5 text-ide-accent" aria-hidden="true" />
        <div><h3 id="theme-heading" className="font-medium">主题设置</h3><p className="mt-1 text-ui-sm/4 text-ide-text-secondary">选择主题后立即应用，并自动保存到当前设备。</p></div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="主题配色">
        {themes.map(item => <button key={item.id} type="button" role="radio" aria-checked={theme === item.id} onClick={() => changeTheme(item.id)} className={`rounded-md border p-3 text-left transition-colors ${theme === item.id ? "border-ide-accent bg-ide-selection-subtle" : "border-ide-border-subtle hover:border-ide-accent"}`}>
          <span className="block font-medium">{item.name}</span><span className="mt-1 block text-ui-sm/4 text-ide-text-secondary">{item.description}</span>
        </button>)}
      </div>
    </section>
  </SettingsPage>;
}
