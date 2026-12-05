import { useGlobalPreference } from "@/hooks/usePersistentState";
import { SettingsPage } from "./SettingsPage";

function normalizeDownloadThreads(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 16 ? value : 4;
}

export function BrowserSettings() {
  const [threads, setThreads] = useGlobalPreference("nexusdesk.browser.downloadThreads", normalizeDownloadThreads);

  return <SettingsPage title="浏览器" description="配置浏览器的下载行为。">
    <div className="space-y-3 text-sm">
      <label htmlFor="browser-download-threads" className="block font-medium">下载线程数</label>
      <select data-allow-native-focus id="browser-download-threads" value={threads} onChange={event => setThreads(Number(event.target.value))} aria-describedby="browser-download-threads-help" className="w-32 rounded border border-ide-panel-border bg-ide-bg px-2 py-1.5 outline-none focus:border-ide-accent">
        {Array.from({ length: 16 }, (_, index) => index + 1).map(count => <option key={count} value={count}>{count}</option>)}
      </select>
      <p id="browser-download-threads-help" className="text-xs text-ide-text-secondary">每个文件使用的下载线程数，支持 1–16，默认为 4。修改会自动保存，对新下载生效。实际并发数取决于文件大小和服务器是否支持分段下载。</p>
    </div>
  </SettingsPage>;
}
