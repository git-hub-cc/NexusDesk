import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { showError } from "@/utils/dialogs";

export const EXIT_MIRROR_FULLSCREEN = "nexusdesk-exit-mirror-fullscreen";
export type ExitMirrorFullscreenEvent = CustomEvent<{ pending?: Promise<void> }>;

export function useEditorFullscreen(ready: boolean) {
  const [fullscreen, setFullscreen] = useState(false);
  const busy = useRef(false);
  const previous = useRef<{ fullscreen: boolean; maximized: boolean } | null>(null);
  const displayWakeQueue = useRef(Promise.resolve());

  const toggle = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      if (!isTauri()) {
        setFullscreen(value => !value);
        return;
      }

      const mirror = new CustomEvent(EXIT_MIRROR_FULLSCREEN, { detail: {} }) as ExitMirrorFullscreenEvent;
      window.dispatchEvent(mirror);
      if (mirror.detail.pending) {
        await mirror.detail.pending;
        return;
      }
      if (await invoke<boolean>("browser_exit_fullscreen")) return;

      const host = getCurrentWindow();
      if (previous.current) {
        const saved = previous.current;
        await host.setFullscreen(saved.fullscreen);
        previous.current = null;
        setFullscreen(false);
        if (!saved.fullscreen && await host.isMaximized() !== saved.maximized) {
          if (saved.maximized) await host.maximize();
          else await host.unmaximize();
        }
      } else {
        const saved = { fullscreen: await host.isFullscreen(), maximized: await host.isMaximized() };
        await host.setFullscreen(true);
        previous.current = saved;
        setFullscreen(true);
      }
    } catch (error) {
      showError(`切换全屏失败：${String(error)}`);
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "F11" || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void toggle();
    };
    window.addEventListener("keydown", onKeyDown, true);

    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (isTauri()) {
      void getCurrentWindow().listen<"F11">("editor-fullscreen-shortcut", ({ payload }) => {
        if (!disposed && payload === "F11") void toggle();
      }).then(stop => {
        if (disposed) stop();
        else unlisten = stop;
      }).catch(error => console.error("注册全屏快捷键监听失败", error));
    }
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [ready, toggle]);

  useEffect(() => {
    if (!fullscreen || !isTauri()) return;
    let disposed = false;
    const update = (enabled: boolean) => {
      displayWakeQueue.current = displayWakeQueue.current
        .then(() => invoke<void>("editor_keep_display_awake", { enabled }))
        .catch(error => {
          console.warn("[editor-fullscreen] display wake request failed", error);
          if (enabled && !disposed) showError(`电脑屏幕常亮设置失败：${String(error)}`);
        });
    };
    const visibilityChanged = () => update(!document.hidden);
    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", visibilityChanged);
      update(false);
    };
  }, [fullscreen]);

  useEffect(() => {
    if (!ready || !fullscreen) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.repeat || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey
        || document.fullscreenElement) return;
      event.preventDefault();
      void toggle();
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [ready, fullscreen, toggle]);

  return { fullscreen, toggle };
}
