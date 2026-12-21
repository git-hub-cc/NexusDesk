import { useEffect, type Ref } from "react";
import { Minimize, Minus, Square, X } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { EditorTabs } from "@/components/editor/EditorTabs";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { refreshAndroidDevices, supportsTabAudio, useAndroidTabAudioStore } from "@/stores/androidTabAudioStore";
import { useLayoutStore } from "@/stores/layoutStore";
import { isSnapshot } from "@/utils/snapshot";
import { TitleBar } from "./TitleBar";

export function WindowTitleBar({ fullscreen, onToggleFullscreen, editorTabBarRef }: {
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  editorTabBarRef: Ref<HTMLDivElement>;
}) {
  const isSplitMode = useWorkspaceStore(state => state.isSplitMode);
  const hasAudioTabs = useWorkspaceStore(state => state.leftTabs.some(supportsTabAudio)
    || (state.isSplitMode && state.rightTabs.some(supportsTabAudio)));
  const mirroring = useAndroidTabAudioStore(state => state.mirrorSessionCount > 0);
  const hasConnectedDevice = useAndroidTabAudioStore(state => !state.deviceDiscoveryFailed
    && (state.devices?.some(device => device.status === "device") ?? false));
  const discoverDevices = hasAudioTabs && !isSnapshot && isTauri();
  const phoneConnected = discoverDevices && (mirroring || hasConnectedDevice);
  const leftSidebarVisible = useLayoutStore(state => state.leftSidebarVisible);
  const appWindow = getCurrentWindow();

  useEffect(() => {
    if (!discoverDevices || mirroring) return;
    let disposed = false;
    const refresh = async () => {
      if (useAndroidTabAudioStore.getState().mirrorSessionCount > 0) return;
      await refreshAndroidDevices({ maxAgeMs: 2500 }).catch(() => {});
      if (disposed || useAndroidTabAudioStore.getState().mirrorSessionCount > 0) return;
      timer = window.setTimeout(refresh, 5000);
    };
    let timer = window.setTimeout(refresh, 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [discoverDevices, mirroring]);

  return (
    <header className="window-title-bar flex h-9 shrink-0 items-center border-b border-ide-panel-border bg-ide-tab-bg select-none">
      <div className={fullscreen ? "hidden" : "flex h-full shrink-0 items-center"} style={{ width: "var(--editor-tabs-left)" }}>
        <TitleBar expanded={leftSidebarVisible} />
      </div>
      <div ref={editorTabBarRef} className="flex min-w-0 flex-1">
        <div className="flex min-w-0" style={isSplitMode ? { width: "var(--editor-tabs-left-width)", flexShrink: 0 } : { flex: 1 }}>
          <div className="min-w-0 flex-1"><EditorTabs pane="left" phoneConnected={phoneConnected} /></div>
        </div>
        {isSplitMode && <div className="min-w-0 flex-1 border-l border-ide-panel-border"><EditorTabs pane="right" phoneConnected={phoneConnected} /></div>}
      </div>
      <div className={fullscreen ? "hidden" : "flex h-full shrink-0 no-drag-region"}>
        <button type="button" className="window-control" aria-label="最小化窗口" onClick={() => void appWindow.minimize()}><Minus size={16} /></button>
        <button type="button" className="window-control" aria-label="最大化或还原窗口" onClick={() => void appWindow.toggleMaximize()}><Square size={14} /></button>
        <button type="button" className="window-control window-control-close" aria-label="关闭窗口" onClick={() => void appWindow.close()}><X size={16} /></button>
      </div>
      {fullscreen && (
        <div className="flex h-full shrink-0 no-drag-region">
          <button type="button" className="window-control !w-auto gap-1.5 px-2" aria-keyshortcuts="Escape F11" title="退出全屏（Esc / F11）" onClick={onToggleFullscreen}>
            <Minimize size={16} aria-hidden="true" />
            <span className="whitespace-nowrap text-ui-sm/4">退出全屏</span>
          </button>
        </div>
      )}
    </header>
  );
}
