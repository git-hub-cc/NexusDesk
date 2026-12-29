import { useNavigationNewTab } from "@/components/navigation/useNavigationNewTab";
import { useGlobalPreference } from "@/hooks/usePersistentState";
import { SettingsPage } from "./SettingsPage";

function normalizeDownloadThreads(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 16 ? value : 4;
}

function normalizeDeveloperTools(value: unknown): boolean {
  return value === true;
}

export function BrowserSettings() {
  const [navigationNewTab, setNavigationNewTab] = useNavigationNewTab();
  const [threads, setThreads] = useGlobalPreference("nexusdesk.browser.downloadThreads", normalizeDownloadThreads);
  const [developerTools, setDeveloperTools] = useGlobalPreference("nexusdesk.browser.developerTools", normalizeDeveloperTools);

  const changeDeveloperTools = (enabled: boolean) => {
    setDeveloperTools(enabled);
  };

  return <SettingsPage title="浏览器" description="配置开发者工具、下载行为和导航页的打开方式。">
    <label className="mb-6 flex items-start gap-2">
      <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={developerTools} onChange={event => changeDeveloperTools(event.target.checked)} />
      <span>允许 F12 打开开发者工具<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">开启后，在浏览器网页中按 F12 打开开发者工具。设置自动保存，对已打开的网页生效。</span></span>
    </label>
    <div className="space-y-3 text-ui-title">
      <label htmlFor="browser-download-threads" className="block font-medium">下载线程数</label>
      <select data-allow-native-focus id="browser-download-threads" value={threads} onChange={event => setThreads(Number(event.target.value))} aria-describedby="browser-download-threads-help" className="w-32 rounded-sm ide-control px-2 py-1.5">
        {Array.from({ length: 16 }, (_, index) => index + 1).map(count => <option key={count} value={count}>{count}</option>)}
      </select>
      <p id="browser-download-threads-help" className="text-ui-sm/4 text-ide-text-secondary">每个文件使用的下载线程数，支持 1–16，默认为 4。修改会自动保存，对新下载生效。实际并发数取决于文件大小和服务器是否支持分段下载。</p>
    </div>
    <section className="mt-6 space-y-4 border-t border-ide-panel-border pt-5" aria-labelledby="browser-navigation-heading">
      <h3 id="browser-navigation-heading" className="font-medium">导航页</h3>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-ide-accent" checked={navigationNewTab} onChange={event => setNavigationNewTab(event.target.checked)} />
        <span>默认在新标签页打开网站和搜索结果<span className="mt-0.5 block text-ui-sm/4 text-ide-text-secondary">开启后，点击网站、点击搜索按钮或按回车搜索都会保留当前导航页。关闭时，按住 Ctrl 点击或按 Ctrl+Enter 也可在新标签页打开。</span></span>
      </label>
    </section>
  </SettingsPage>;
}
