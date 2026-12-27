import { useCallback, useEffect, useRef, useState } from "react";
import { androidAlertVolumeKey, normalizeAndroidAlertVolume, playAndroidAlert, useAndroidAlertStore } from "@/stores/androidAlertStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { refreshAndroidDevices, useAndroidTabAudioStore, watchAndroidDevices } from "@/stores/androidTabAudioStore";
import { hasAndroidMirrorTab, useWorkspaceStore } from "@/stores/workspaceStore";
import { useGlobalPreference } from "@/hooks/usePersistentState";
import { SettingsPage } from "./SettingsPage";

const inputClass = "block w-full rounded-sm ide-control px-2 py-1.5";
const buttonClass = "rounded-sm ide-button ide-button-secondary px-3 py-1.5";

export function AndroidConnectionSettings() {
  const sessions = useTerminalStore(state => state.sessions);
  const { rule, playing, message, failed, previewTarget, previewText } = useAndroidAlertStore();
  const [alertVolume, setAlertVolume] = useGlobalPreference(androidAlertVolumeKey, normalizeAndroidAlertVolume);
  const [volumeInput, setVolumeInput] = useState<string | null>(null);
  const mirrorOpen = useWorkspaceStore(hasAndroidMirrorTab);
  const serial = useAndroidTabAudioStore(state => state.deviceSerial);
  const discoveredDevices = useAndroidTabAudioStore(state => state.devices);
  const deviceError = useAndroidTabAudioStore(state => state.deviceDiscoveryError);
  const [sessionId, setSessionId] = useState(rule?.sessionId ?? "");
  const [fromBottom, setFromBottom] = useState(String(rule?.fromBottom ?? 7));
  const [pattern, setPattern] = useState(
    rule?.pattern.source ?? /Worked for (?:(\d+)m )?(\d+)s • \d{2}:\d{2}/.source,
  );
  const devices = discoveredDevices ?? [];
  const deviceRequest = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(false);

  function commitVolume() {
    const volume = volumeInput?.trim() ? normalizeAndroidAlertVolume(Number(volumeInput)) : alertVolume;
    setAlertVolume(volume);
    setVolumeInput(null);
    return volume;
  }

  const refreshDevices = useCallback(async (recover = false) => {
    if (hasAndroidMirrorTab(useWorkspaceStore.getState())) return;
    deviceRequest.current?.abort();
    const request = new AbortController();
    deviceRequest.current = request;
    setLoading(true);
    try {
      const list = await refreshAndroidDevices({ recover });
      if (request.signal.aborted || hasAndroidMirrorTab(useWorkspaceStore.getState())) return;
      const connected = list.filter(device => device.status === "device");
      const preferred = useAndroidAlertStore.getState().rule?.serial;
      useAndroidTabAudioStore.setState(({ deviceSerial }) => {
        const device = connected.find(device => device.serial === preferred)
          ?? (connected.length === 1 ? connected[0] : undefined);
        return { deviceSerial: deviceSerial || device?.serial || "" };
      });
    } catch {
      // 查询失败由设备状态统一显示。
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (mirrorOpen) return;
    const refresh = () => document.hidden ? undefined : refreshDevices();
    void refresh();
    const unwatch = watchAndroidDevices(refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      unwatch();
      document.removeEventListener("visibilitychange", refresh);
      deviceRequest.current?.abort();
    };
  }, [mirrorOpen, refreshDevices]);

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
  const selected = devices.find(device => device.serial === serial);
  const connected = !deviceError && selected?.status === "device";
  const hasSession = sessions.some(session => session.id === sessionId);
  useEffect(() => {
    if (!hasSession || !validLine) return;
    useAndroidAlertStore.setState({ previewTarget: { sessionId, fromBottom: line }, previewText: undefined });
    return () => useAndroidAlertStore.setState({ previewTarget: null, previewText: undefined });
  }, [hasSession, validLine, sessionId, line]);
  const text = previewTarget?.sessionId === sessionId && previewTarget.fromBottom === line
    ? previewText
    : undefined;

  return <SettingsPage title="安卓连接" description="选择安卓设备并配置终端提醒。">
    <div className="space-y-5 text-ui-title">
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-device">安卓设备</label>
        <div className="flex gap-2">
          <select data-allow-native-focus id="android-alert-device" className={`${inputClass} disabled:opacity-60`} value={selected ? serial : ""} disabled={mirrorOpen || Boolean(deviceError)} onChange={event => {
            if (!hasAndroidMirrorTab(useWorkspaceStore.getState())) {
              useAndroidTabAudioStore.setState({ deviceSerial: event.target.value });
            }
          }}>
            <option value="">{!mirrorOpen && loading ? (discoveredDevices === null ? "正在连接 ADB…" : "正在查找设备…") : !mirrorOpen && !deviceError && discoveredDevices && !devices.length ? "未发现设备" : "请选择已连接并授权的手机"}</option>
            {devices.map(device => <option key={device.serial} value={device.serial} disabled={device.status !== "device"}>
              {device.model} · {device.serial}{device.status === "unauthorized" ? "（请在手机授权）" : device.status === "unsupported" ? "（需要 Android 13 或更高版本）" : device.status === "version_unknown" ? "（无法读取 Android 版本，请刷新设备）" : device.status !== "device" ? `（${device.status}）` : ""}
            </option>)}
          </select>
          <button type="button" className={`${buttonClass} shrink-0`} disabled={mirrorOpen || loading} onClick={() => void refreshDevices(true)}>刷新设备</button>
        </div>
        {!mirrorOpen && deviceError && <p role="alert" className="text-ide-status-red">{deviceError}</p>}
        {mirrorOpen && <p className="text-ui-sm/4 text-ide-text-secondary">请在已打开的安卓连接页面选择或刷新设备。</p>}
      </div>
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
        <p id="android-alert-volume-help" className="text-ui-sm/4 text-ide-text-secondary">可设为 1% 到 100%，调整后自动保存。实际响度也受手机闹钟音量影响。</p>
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
        <p className="text-ui-sm/4 text-ide-text-secondary">1 表示最后一行文字，自动换行的内容按一行计。</p>
        {!validLine && <p className="text-ide-status-red">请输入大于等于 1 的整数。</p>}
        {hasSession && validLine && <div className="space-y-1">
          <p className="text-ui-sm/4 text-ide-text-secondary">倒数第 {line} 行预览</p>
          <pre className="max-h-32 select-text overflow-auto whitespace-pre-wrap break-all rounded-sm border border-ide-panel-border bg-ide-bg p-2 font-mono text-ui-sm/4">{text === undefined ? "终端暂无这一行" : text || "（空行）"}</pre>
        </div>}
      </div>
      <div className="space-y-2">
        <label className="block font-medium" htmlFor="android-alert-pattern">正则表达式</label>
        <input data-allow-native-focus id="android-alert-pattern" className={`${inputClass} font-mono`} value={pattern} placeholder="完成|Done" onChange={event => setPattern(event.target.value)} />
        {pattern && !expression && <p className="text-ide-status-red">正则表达式无效。</p>}
        {expression && text !== undefined && <p role="status" className="text-ui-sm/4 text-ide-text-secondary">
          {expression.test(text) ? "预览结果：匹配" : "预览结果：未匹配"}
        </p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass} disabled={!connected || !hasSession || !validLine || !expression} onClick={() => {
          if (expression) useAndroidAlertStore.setState({ rule: { serial, sessionId, fromBottom: line, pattern: expression } });
        }}>{rule ? "应用更改" : "开始监听"}</button>
        {rule && <button type="button" className={buttonClass} onClick={() => useAndroidAlertStore.setState({ rule: null })}>停止监听</button>}
        {rule && <span role="status" className="text-ide-text-secondary">正在监听 {sessions.find(session => session.id === rule.sessionId)?.name}</span>}
      </div>
      {message && <p role="status" className={failed ? "text-ide-status-red" : "text-ide-text-secondary"}>{message}</p>}
      </section>
    </div>
  </SettingsPage>;
}
