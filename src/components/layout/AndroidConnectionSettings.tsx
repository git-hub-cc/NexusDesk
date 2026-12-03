import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { androidAlertVolumeKey, normalizeAndroidAlertVolume, playAndroidAlert, useAndroidAlertStore } from "@/stores/androidAlertStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { startAndroidTabAudio, stopAndroidTabAudio, supportsTabAudio, tabAudioAvailable, useAndroidTabAudioStore, type AndroidDevice } from "@/stores/androidTabAudioStore";
import { useGlobalPreference } from "@/hooks/usePersistentState";
import { SettingsPage } from "./SettingsPage";

const inputClass = "block w-full rounded border border-ide-panel-border bg-ide-bg px-2 py-1.5 outline-none focus:border-ide-accent";
const buttonClass = "rounded border border-ide-panel-border px-3 py-1.5 hover:bg-white/10 disabled:opacity-50";

export function AndroidConnectionSettings() {
  const sessions = useTerminalStore(state => state.sessions);
  const { rule, playing, message, failed, previewTarget, previewText } = useAndroidAlertStore();
  const [alertVolume, setAlertVolume] = useGlobalPreference(androidAlertVolumeKey, normalizeAndroidAlertVolume);
  const [volumeInput, setVolumeInput] = useState<string | null>(null);
  const deviceSerial = useAndroidTabAudioStore(state => state.deviceSerial);
  const [serial, setSerial] = useState(deviceSerial || rule?.serial || "");
  const playback = useAndroidTabAudioStore(state => state.playback);
  const labels = useAndroidTabAudioStore(state => state.labels);
  const leftTabs = useWorkspaceStore(state => state.leftTabs);
  const rightTabs = useWorkspaceStore(state => state.rightTabs);
  const [tabId, setTabId] = useState("");
  const audioTabs = [...new Map([...leftTabs, ...rightTabs].filter(supportsTabAudio).map(tab => [tab.id, tab])).values()];
  const selectedTab = audioTabs.find(tab => tab.id === tabId);
  const playingTab = audioTabs.find(tab => tab.id === playback?.tabId);
  const [sessionId, setSessionId] = useState(rule?.sessionId ?? "");
  const [fromBottom, setFromBottom] = useState(String(rule?.fromBottom ?? 7));
  const [pattern, setPattern] = useState(
    rule?.pattern.source ?? /Worked for (?:(\d+)m )?(\d+)s • \d{2}:\d{2}/.source,
  );
  const [devices, setDevices] = useState<AndroidDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const [deviceError, setDeviceError] = useState("");

  function commitVolume() {
    const volume = volumeInput?.trim() ? normalizeAndroidAlertVolume(Number(volumeInput)) : alertVolume;
    setAlertVolume(volume);
    setVolumeInput(null);
    return volume;
  }

  async function refreshDevices(recover = false) {
    setLoading(true);
    setDeviceError("");
    try {
      const connected = (await invoke<AndroidDevice[]>("mirror_devices", { recover }))
        .filter(device => device.status === "device");
      setDevices(connected);
      setSerial(current => current || (connected.length === 1 ? connected[0].serial : ""));
    } catch (error) {
      setDevices([]);
      setDeviceError(String(error));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refreshDevices(); }, []);

  let expression: RegExp | undefined;
  if (pattern) {
    try {
      expression = new RegExp(pattern);
    } catch {
      // 输入无效时保留原文，方便用户修正。
    }
  }
  const line = Number(fromBottom);
  const validLine = Number.isInteger(line) && line >= 1;
  const connected = devices.some(device => device.serial === serial);
  const hasSession = sessions.some(session => session.id === sessionId);
  useEffect(() => {
    if (!hasSession || !validLine) return;
    useAndroidAlertStore.setState({ previewTarget: { sessionId, fromBottom: line }, previewText: undefined });
    return () => useAndroidAlertStore.setState({ previewTarget: null, previewText: undefined });
  }, [hasSession, validLine, sessionId, line]);
  const text = previewTarget?.sessionId === sessionId && previewTarget.fromBottom === line
    ? previewText
    : undefined;

  return <SettingsPage title="安卓连接" description="使用安卓设备播放终端提醒和编辑区标签页的声音。">
    <div className="space-y-5 text-sm">
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-device">安卓设备</label>
        <div className="flex gap-2">
          <select data-allow-native-focus id="android-alert-device" className={inputClass} value={connected ? serial : ""} onChange={event => {
            setSerial(event.target.value);
            useAndroidTabAudioStore.setState({ deviceSerial: event.target.value });
          }}>
            <option value="">{loading ? "正在查找设备…" : "请选择已连接并授权的手机"}</option>
            {devices.map(device => <option key={device.serial} value={device.serial}>{device.model} · {device.serial}</option>)}
          </select>
          <button type="button" className={`${buttonClass} shrink-0`} disabled={loading} onClick={() => void refreshDevices(true)}>刷新设备</button>
        </div>
        {deviceError && <p role="alert" className="text-red-400">{deviceError}</p>}
        <p className="text-xs text-gray-400">通过 ADB 连接 Android 7.0 或更高版本的手机。</p>
        <p className="text-xs text-gray-400">可在工作台的「安卓连接」页面选中通过 USB 连接的手机，点击「切换到 Wi-Fi」。切换后，回到这里刷新设备。</p>
      </div>
      {tabAudioAvailable && <section className="space-y-3 border-t border-ide-panel-border pt-4" aria-labelledby="android-tab-audio-heading">
        <h3 id="android-tab-audio-heading" className="font-semibold">标签页声音</h3>
        <label className="block font-medium" htmlFor="android-audio-tab">编辑区标签页</label>
        <div className="flex flex-wrap items-center gap-2">
          <select data-allow-native-focus id="android-audio-tab" className={`${inputClass} min-w-0 flex-1`}
            value={selectedTab?.id ?? ""} onChange={event => setTabId(event.target.value)}>
            <option value="">{audioTabs.length ? "请选择标签页" : "请先打开音乐或网页标签页"}</option>
            {audioTabs.map(tab => <option key={tab.id} value={tab.id}>{tab.title}</option>)}
          </select>
          <button type="button" className={buttonClass}
            disabled={!connected || !selectedTab || !labels[selectedTab.id] || playback?.tabId === selectedTab.id || playback?.status === "connecting" || playback?.status === "stopping"}
            onClick={() => { if (selectedTab) void startAndroidTabAudio(selectedTab, devices.find(device => device.serial === serial)); }}>在手机上播放</button>
          {playback && <button type="button" className={buttonClass} disabled={playback.status === "stopping"}
            onClick={() => void stopAndroidTabAudio()}>停止</button>}
        </div>
        <p className="text-xs text-gray-400">使用手机的媒体音量。切换到其他编辑区标签页时，声音继续播放。</p>
        {selectedTab && !labels[selectedTab.id] && <p className="text-xs text-gray-400">请先打开该标签页并等待加载完成。</p>}
        {playback && <p role="status" className="text-xs text-gray-400">
          {playingTab?.title ?? "标签页"} · {playback.device.model || playback.device.serial} · {{
            connecting: "正在连接", waiting: "等待标签页播放", playing: "正在播放",
            unsupported: "当前媒体无法转发", stopping: "正在停止",
          }[playback.status]}
        </p>}
      </section>}
      <section className="space-y-5 border-t border-ide-panel-border pt-4" aria-labelledby="android-alert-heading">
      <h3 id="android-alert-heading" className="font-semibold">终端提醒</h3>
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-volume">提醒音量</label>
        <div className="flex items-center gap-2">
          <input data-allow-native-focus id="android-alert-volume" className={`${inputClass} max-w-28`} type="number" min={1} max={100} step={0.1}
            value={volumeInput ?? alertVolume} aria-describedby="android-alert-volume-help"
            onChange={event => {
              setVolumeInput(event.currentTarget.value);
              const volume = event.currentTarget.valueAsNumber;
              if (volume >= 1 && volume <= 100) setAlertVolume(volume);
            }}
            onBlur={() => { if (volumeInput !== null) commitVolume(); }}
            onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
          <span aria-hidden="true">%</span>
          <button type="button" className={buttonClass} disabled={!connected || playing} onClick={() => void playAndroidAlert(serial, commitVolume())}>测试外放</button>
        </div>
        <p id="android-alert-volume-help" className="text-xs text-gray-400">可设为 1% 到 100%，调整后自动保存。实际响度也受手机闹钟音量影响。</p>
      </div>
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-session">底部面板标签页</label>
        <select data-allow-native-focus id="android-alert-session" className={inputClass} value={hasSession ? sessionId : ""} onChange={event => setSessionId(event.target.value)}>
          <option value="">{sessions.length ? "请选择标签页" : "请先打开终端或 Codex 标签页"}</option>
          {sessions.map((session, index) => <option key={session.id} value={session.id}>{index + 1}. {session.name}{session.cwd ? ` · ${session.cwd}` : ""}</option>)}
        </select>
      </div>
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-line">倒数第几行</label>
        <input data-allow-native-focus id="android-alert-line" className={`${inputClass} max-w-32`} type="number" min={1} step={1} value={fromBottom} onChange={event => setFromBottom(event.target.value)} />
        <p className="text-xs text-gray-400">1 表示最后一行文字，自动换行的内容按一行计。</p>
        {!validLine && <p className="text-red-400">请输入大于等于 1 的整数。</p>}
        {hasSession && validLine && <div className="space-y-1">
          <p className="text-xs text-gray-400">倒数第 {line} 行预览</p>
          <pre className="max-h-32 select-text overflow-auto whitespace-pre-wrap break-all rounded border border-ide-panel-border bg-ide-bg p-2 font-mono text-xs">{text === undefined ? "终端暂无这一行" : text || "（空行）"}</pre>
        </div>}
      </div>
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-pattern">正则表达式</label>
        <input data-allow-native-focus id="android-alert-pattern" className={`${inputClass} font-mono`} value={pattern} placeholder="完成|Done" onChange={event => setPattern(event.target.value)} />
        {pattern && !expression && <p className="text-red-400">正则表达式无效。</p>}
        {expression && text !== undefined && <p role="status" className="text-xs text-gray-400">
          {expression.test(text) ? "预览结果：匹配" : "预览结果：未匹配"}
        </p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass} disabled={!connected || !hasSession || !validLine || !expression} onClick={() => {
          if (expression) useAndroidAlertStore.setState({ rule: { serial, sessionId, fromBottom: line, pattern: expression } });
        }}>{rule ? "应用更改" : "开始监听"}</button>
        {rule && <button type="button" className={buttonClass} onClick={() => useAndroidAlertStore.setState({ rule: null })}>停止监听</button>}
        {rule && <span role="status" className="text-gray-400">正在监听 {sessions.find(session => session.id === rule.sessionId)?.name}</span>}
      </div>
      <p role="status" className={failed ? "text-red-400" : "text-gray-400"}>{playing ? "正在播放提醒音…" : message}</p>
      </section>
    </div>
  </SettingsPage>;
}
